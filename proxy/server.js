#!/usr/bin/env node
/**
 * Dragon Code Proxy Server
 * 
 * Accepts Anthropic Messages API format requests from Dragon Code CLI,
 * translates them to OpenAI Chat Completions format, and forwards to
 * any OpenAI-compatible endpoint (OpenRouter, Together, Ollama, etc.)
 * 
 * Usage:
 *   node proxy/server.js [--port 8082] [--config ~/.dragon/models.json]
 * 
 * Then run Dragon Code with:
 *   ANTHROPIC_BASE_URL=http://localhost:8082 dragon
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

// --- Config ---
const DEFAULT_PORT = 8082;
const DEFAULT_CONFIG_PATH = path.join(process.env.HOME || '~', '.dragon', 'models.json');

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = { port: DEFAULT_PORT, configPath: DEFAULT_CONFIG_PATH };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) opts.port = parseInt(args[i + 1]);
    if (args[i] === '--config' && args[i + 1]) opts.configPath = args[i + 1];
  }
  return opts;
}

function loadConfig(configPath) {
  const defaultConfig = {
    default_provider: 'openrouter',
    providers: {
      openrouter: {
        base_url: 'https://openrouter.ai/api/v1',
        api_key_env: 'OPENROUTER_API_KEY',
        models: {
          'claude-sonnet-4-20250514': 'anthropic/claude-sonnet-4',
          'claude-opus-4-20250514': 'anthropic/claude-opus-4',
        }
      },
      ollama: {
        base_url: 'http://localhost:11434/v1',
        api_key: 'ollama',
        models: {
          'claude-sonnet-4-20250514': 'qwen2.5-coder:32b',
        }
      }
    }
  };

  if (fs.existsSync(configPath)) {
    try {
      return JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    } catch (e) {
      console.error(`⚠️ Failed to parse ${configPath}, using defaults`);
    }
  }
  return defaultConfig;
}

// --- Format Conversion: Anthropic → OpenAI ---

function convertAnthropicToOpenAI(anthropicReq, targetModel) {
  const messages = [];

  // System prompt
  if (anthropicReq.system) {
    if (typeof anthropicReq.system === 'string') {
      messages.push({ role: 'system', content: anthropicReq.system });
    } else if (Array.isArray(anthropicReq.system)) {
      // Anthropic system can be array of {type:'text', text:'...'}
      const systemText = anthropicReq.system
        .filter(b => b.type === 'text')
        .map(b => b.text)
        .join('\n\n');
      if (systemText) messages.push({ role: 'system', content: systemText });
    }
  }

  // Convert messages
  for (const msg of (anthropicReq.messages || [])) {
    if (msg.role === 'user') {
      messages.push(convertUserMessage(msg));
    } else if (msg.role === 'assistant') {
      messages.push(convertAssistantMessage(msg));
    }
  }

  const openaiReq = {
    model: targetModel,
    messages,
    stream: anthropicReq.stream || false,
  };

  // Optional params
  if (anthropicReq.max_tokens) openaiReq.max_tokens = anthropicReq.max_tokens;
  if (anthropicReq.temperature != null) openaiReq.temperature = anthropicReq.temperature;
  if (anthropicReq.top_p != null) openaiReq.top_p = anthropicReq.top_p;
  if (anthropicReq.stop_sequences) openaiReq.stop = anthropicReq.stop_sequences;

  // Tools
  if (anthropicReq.tools && anthropicReq.tools.length > 0) {
    openaiReq.tools = anthropicReq.tools.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description || '',
        parameters: tool.input_schema || {},
      }
    }));
  }

  return openaiReq;
}

function convertUserMessage(msg) {
  if (typeof msg.content === 'string') {
    return { role: 'user', content: msg.content };
  }

  // Array content blocks
  const parts = [];
  const toolResults = [];

  for (const block of (msg.content || [])) {
    if (block.type === 'text') {
      parts.push({ type: 'text', text: block.text });
    } else if (block.type === 'image') {
      parts.push({
        type: 'image_url',
        image_url: {
          url: block.source?.type === 'base64'
            ? `data:${block.source.media_type};base64,${block.source.data}`
            : block.source?.url || '',
        }
      });
    } else if (block.type === 'tool_result') {
      toolResults.push(block);
    }
  }

  // If there are tool_results, they become separate messages
  if (toolResults.length > 0) {
    // Return array — caller must flatten
    const result = [];
    for (const tr of toolResults) {
      let content = '';
      if (typeof tr.content === 'string') {
        content = tr.content;
      } else if (Array.isArray(tr.content)) {
        content = tr.content
          .filter(b => b.type === 'text')
          .map(b => b.text)
          .join('\n');
      }
      result.push({
        role: 'tool',
        tool_call_id: tr.tool_use_id,
        content: content,
      });
    }
    if (parts.length > 0) {
      result.push({
        role: 'user',
        content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts,
      });
    }
    return result; // Flatten needed
  }

  return {
    role: 'user',
    content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts,
  };
}

function convertAssistantMessage(msg) {
  if (typeof msg.content === 'string') {
    return { role: 'assistant', content: msg.content };
  }

  const textParts = [];
  const toolCalls = [];

  for (const block of (msg.content || [])) {
    if (block.type === 'text') {
      textParts.push(block.text);
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: {
          name: block.name,
          arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input),
        }
      });
    }
  }

  const result = { role: 'assistant' };
  if (textParts.length > 0) result.content = textParts.join('\n');
  else result.content = null;
  if (toolCalls.length > 0) result.tool_calls = toolCalls;

  return result;
}

// Fix: convertUserMessage may return arrays for tool_result
function flattenMessages(messages) {
  const flat = [];
  for (const m of messages) {
    if (Array.isArray(m)) flat.push(...m);
    else flat.push(m);
  }
  return flat;
}

// --- Format Conversion: OpenAI → Anthropic (response) ---

function convertOpenAIResponseToAnthropic(openaiResp, originalModel) {
  const content = [];

  for (const choice of (openaiResp.choices || [])) {
    const msg = choice.message || choice.delta || {};

    if (msg.content) {
      content.push({ type: 'text', text: msg.content });
    }

    if (msg.tool_calls) {
      for (const tc of msg.tool_calls) {
        let input;
        try {
          input = JSON.parse(tc.function.arguments);
        } catch {
          input = { raw: tc.function.arguments };
        }
        content.push({
          type: 'tool_use',
          id: tc.id || `toolu_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          name: tc.function.name,
          input,
        });
      }
    }
  }

  if (content.length === 0) {
    content.push({ type: 'text', text: '' });
  }

  const finishReason = openaiResp.choices?.[0]?.finish_reason;
  let stopReason = 'end_turn';
  if (finishReason === 'tool_calls') stopReason = 'tool_use';
  else if (finishReason === 'length') stopReason = 'max_tokens';
  else if (finishReason === 'stop') stopReason = 'end_turn';

  return {
    id: openaiResp.id || `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: originalModel,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: openaiResp.usage?.prompt_tokens || 0,
      output_tokens: openaiResp.usage?.completion_tokens || 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  };
}

// --- Streaming: OpenAI SSE → Anthropic SSE ---

function createAnthropicStreamStart(originalModel) {
  return {
    type: 'message_start',
    message: {
      id: `msg_${Date.now()}`,
      type: 'message',
      role: 'assistant',
      model: originalModel,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    }
  };
}

function convertOpenAIStreamChunk(chunk, state) {
  const events = [];
  const delta = chunk.choices?.[0]?.delta;
  const finishReason = chunk.choices?.[0]?.finish_reason;

  if (!delta && !finishReason) return events;

  if (delta?.content) {
    if (!state.textBlockStarted) {
      events.push({
        type: 'content_block_start',
        index: state.blockIndex,
        content_block: { type: 'text', text: '' }
      });
      state.textBlockStarted = true;
    }
    events.push({
      type: 'content_block_delta',
      index: state.blockIndex,
      delta: { type: 'text_delta', text: delta.content }
    });
  }

  if (delta?.tool_calls) {
    for (const tc of delta.tool_calls) {
      const tcIndex = tc.index ?? 0;
      const key = `tool_${tcIndex}`;

      if (tc.id) {
        // New tool call start
        if (state.textBlockStarted) {
          events.push({ type: 'content_block_stop', index: state.blockIndex });
          state.blockIndex++;
          state.textBlockStarted = false;
        }
        state.toolCalls[key] = { id: tc.id, name: tc.function?.name || '', args: '' };
        events.push({
          type: 'content_block_start',
          index: state.blockIndex + tcIndex,
          content_block: {
            type: 'tool_use',
            id: tc.id,
            name: tc.function?.name || '',
            input: {},
          }
        });
      }

      if (tc.function?.arguments) {
        if (state.toolCalls[key]) state.toolCalls[key].args += tc.function.arguments;
        events.push({
          type: 'content_block_delta',
          index: state.blockIndex + tcIndex,
          delta: { type: 'input_json_delta', partial_json: tc.function.arguments }
        });
      }
    }
  }

  if (finishReason) {
    // Close any open blocks
    if (state.textBlockStarted) {
      events.push({ type: 'content_block_stop', index: state.blockIndex });
    }
    for (const key of Object.keys(state.toolCalls)) {
      const idx = parseInt(key.split('_')[1]) || 0;
      events.push({ type: 'content_block_stop', index: state.blockIndex + idx });
    }

    let stopReason = 'end_turn';
    if (finishReason === 'tool_calls') stopReason = 'tool_use';
    else if (finishReason === 'length') stopReason = 'max_tokens';

    events.push({
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: chunk.usage?.completion_tokens || state.outputTokens }
    });
    events.push({ type: 'message_stop' });
  }

  return events;
}

// --- HTTP Proxy ---

function proxyRequest(targetUrl, apiKey, openaiBody, isStream, res, originalModel) {
  const url = new URL(targetUrl);
  const mod = url.protocol === 'https:' ? https : http;

  const postData = JSON.stringify(openaiBody);

  const reqOpts = {
    hostname: url.hostname,
    port: url.port || (url.protocol === 'https:' ? 443 : 80),
    path: url.pathname + '/chat/completions',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(postData),
      'Authorization': `Bearer ${apiKey}`,
    }
  };

  const proxyReq = mod.request(reqOpts, (proxyRes) => {
    if (isStream) {
      handleStreamResponse(proxyRes, res, originalModel);
    } else {
      handleNonStreamResponse(proxyRes, res, originalModel);
    }
  });

  proxyReq.on('error', (err) => {
    console.error('Proxy error:', err.message);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: { type: 'api_error', message: `Proxy error: ${err.message}` }
    }));
  });

  proxyReq.write(postData);
  proxyReq.end();
}

function handleNonStreamResponse(proxyRes, res, originalModel) {
  let body = '';
  proxyRes.on('data', chunk => body += chunk);
  proxyRes.on('end', () => {
    try {
      const openaiResp = JSON.parse(body);
      if (openaiResp.error) {
        res.writeHead(proxyRes.statusCode || 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'api_error', message: openaiResp.error.message || body }
        }));
        return;
      }
      const anthropicResp = convertOpenAIResponseToAnthropic(openaiResp, originalModel);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(anthropicResp));
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'api_error', message: `Parse error: ${e.message}` }
      }));
    }
  });
}

function handleStreamResponse(proxyRes, res, originalModel) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });

  // Send message_start
  const startEvent = createAnthropicStreamStart(originalModel);
  res.write(`event: message_start\ndata: ${JSON.stringify(startEvent)}\n\n`);

  const state = {
    blockIndex: 0,
    textBlockStarted: false,
    toolCalls: {},
    outputTokens: 0,
  };

  let buffer = '';

  proxyRes.on('data', (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop() || ''; // Keep incomplete line

    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const data = line.slice(6).trim();
      if (data === '[DONE]') continue;

      try {
        const parsed = JSON.parse(data);
        const events = convertOpenAIStreamChunk(parsed, state);
        for (const evt of events) {
          res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
        }
      } catch (e) {
        // Skip unparseable chunks
      }
    }
  });

  proxyRes.on('end', () => {
    res.end();
  });

  proxyRes.on('error', (err) => {
    console.error('Stream error:', err.message);
    res.end();
  });
}

// --- Main Server ---

function startServer() {
  const opts = parseArgs();
  const config = loadConfig(opts.configPath);

  const server = http.createServer((req, res) => {
    // CORS
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');

    if (req.method === 'OPTIONS') {
      res.writeHead(200);
      res.end();
      return;
    }

    // Route: POST /v1/messages (Anthropic Messages API)
    if (req.method === 'POST' && req.url?.startsWith('/v1/messages')) {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        try {
          const anthropicReq = JSON.parse(body);
          const requestedModel = anthropicReq.model || '';

          // Find provider and target model
          const providerName = config.default_provider || 'openrouter';
          const provider = config.providers[providerName];
          if (!provider) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              type: 'error',
              error: { type: 'invalid_request_error', message: `Unknown provider: ${providerName}` }
            }));
            return;
          }

          const targetModel = provider.models?.[requestedModel] || requestedModel;
          const apiKey = provider.api_key || process.env[provider.api_key_env || ''] || '';

          if (!apiKey) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              type: 'error',
              error: { type: 'authentication_error', message: `No API key. Set ${provider.api_key_env || 'API key'} or configure api_key in models.json` }
            }));
            return;
          }

          // Convert request
          const openaiReq = convertAnthropicToOpenAI(anthropicReq, targetModel);
          // Flatten messages (tool_result handling)
          openaiReq.messages = flattenMessages(openaiReq.messages);

          const isStream = anthropicReq.stream || false;
          openaiReq.stream = isStream;

          console.log(`🐉 ${requestedModel} → ${targetModel} (${providerName})${isStream ? ' [stream]' : ''}`);

          proxyRequest(provider.base_url, apiKey, openaiReq, isStream, res, requestedModel);
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            type: 'error',
            error: { type: 'invalid_request_error', message: e.message }
          }));
        }
      });
      return;
    }

    // Route: GET / — health check
    if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        service: 'Dragon Code Proxy',
        providers: Object.keys(config.providers),
      }));
      return;
    }

    // 404
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found. Use POST /v1/messages' }));
  });

  server.listen(opts.port, () => {
    console.log(`\n🐉 Dragon Code Proxy running on http://localhost:${opts.port}`);
    console.log(`   Provider: ${config.default_provider}`);
    console.log(`   Config: ${opts.configPath}`);
    console.log(`\n   Usage: ANTHROPIC_BASE_URL=http://localhost:${opts.port} dragon\n`);
  });
}

startServer();
