// Run after npm run build in an isolated environment with the account key.
// No CRM connections or external tool execution. Only synthetic input.
const OpenAI = require('openai').default;
const { ChatAgentService } = require('../dist/chat-agent.service');
const { responseModel, responseOptions, failureStatus } = require('../dist/ai-runtime');

async function check() {
  const model = responseModel();
  const tools = ChatAgentService.prototype.getTools();
  if (!process.env.OPENAI_API_KEY) throw Error('missing key');
  const client = new OpenAI({ ...responseOptions, baseURL: 'https://api.openai.com/v1' });
  const base = { model, tools, store: false };
  const hello = await client.responses.create({ ...base, input: 'Hola. Responde solo con un saludo en español.' });
  if (!hello.output_text.trim() || hello.output.some(x => x.type === 'function_call')) throw Error('greeting');
  const input = [{ role: 'user', content: 'Consulta el pedido ficticio #12345, correo test@example.invalid.' }];
  const order = await client.responses.create({ ...base, input, tool_choice: { type: 'function', name: 'lookup_order' } });
  const call = order.output.find(x => x.type === 'function_call' && x.name === 'lookup_order');
  if (!call || !JSON.parse(call.arguments).order_reference) throw Error('lookup');
  const result = await client.responses.create({ ...base, tool_choice: 'none',
    input: [...input, ...order.output, { type: 'function_call_output', call_id: call.call_id,
      output: JSON.stringify({ found: true, status: 'en preparación', tracking: null }) }],
    instructions: 'Responde en español con el estado de preparación verificado. No inventes una guía.' });
  if (!/prepar/i.test(result.output_text)) throw Error('result');
  console.log({ model, actual: result.model, tools: tools.length, greeting: true, lookup_order: true });
}
check().catch(error => {
  console.error({ status: failureStatus(error), configured: Boolean(process.env.OPENAI_API_KEY) });
  process.exitCode = 1;
});
