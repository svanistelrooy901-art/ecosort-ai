import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createHandler, MODEL, modelPrompt, parseModelResponse, validateImage, type Env} from '../src/index';
import {issueCategories, parsePrediction, selectCategory} from '../../shared/environment';
import {guidance} from '../../shared/guidance';
import {endpoint, identify, ApiError, apiMessage} from '../../src/lib/api';
const jpeg = btoa(String.fromCharCode(255, 216, 255) + 'a'.repeat(100) + String.fromCharCode(255, 217));
const valid = {category: 'agricultural_waste', certainty: 'likely', summary: 'Daun dan ranting kelihatan.', observations: ['Daun kering kelihatan.']};
function environment(raw: unknown = {response: JSON.stringify(valid)}): Env {
  return {AI: {run: vi.fn().mockResolvedValue(raw)}, DEMO_ACCESS_CODE: 'a-long-random-demo-code', AI_ENABLED: 'true', SCAN_LIMITER: {limit: vi.fn().mockResolvedValue({success: true})}};
}
function request(body: unknown = {image: jpeg, language: 'ms'}, headers: Record<string, string> = {}) {
  return new Request('https://demo.test/v2/identify', {method: 'POST', headers: {Authorization: 'Bearer a-long-random-demo-code', 'Content-Type': 'application/json', ...headers}, body: JSON.stringify(body)});
}
beforeEach(() => {vi.spyOn(console, 'warn').mockImplementation(() => {});});
afterEach(() => {vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks();});
describe('environmental prediction contract and correction', () => {
  it.each(issueCategories)('accepts category %s', category => expect(parsePrediction({...valid, category}).category).toBe(category));
  it('normalises uncertainty without treating the candidate category as confirmed', () => expect(parsePrediction({...valid, certainty: 'uncertain'})).toMatchObject({category: 'unknown', certainty: 'uncertain'}));
  it.each([{...valid, category: 'illegal'}, {...valid, certainty: 0.92}, {...valid, certainty: ['likely']}, {...valid, summary: ''}, {...valid, summary: 'x'.repeat(501)}, {...valid, observations: []}, {...valid, observations: ['x'.repeat(181)]}, {...valid, observations: ['x', 'x', 'x', 'x', 'x']}, {...valid, disposal: 'burn'}, null])('rejects malformed model data %#', value => expect(() => parsePrediction(value)).toThrow());
  it('requires confirmation before accepting an AI selection', () => expect(selectCategory(parsePrediction(valid), 'agricultural_waste').confirmed).toBe(false));
  it('records a correction without altering the original AI result', () => {const prediction = parsePrediction(valid); expect(selectCategory(prediction, 'domestic_waste', true)).toEqual({category: 'domestic_waste', source: 'user', confirmed: true}); expect(prediction.category).toBe('agricultural_waste');});
  it('does not confirm unknown even after user action', () => expect(selectCategory(null, 'unknown', true).confirmed).toBe(false));
  it('labels no-AI manual selection honestly', () => expect(selectCategory(null, 'domestic_waste', true).source).toBe('user'));
  it('provides bilingual guidance for every supported category', () => {for (const category of issueCategories) for (const lang of ['ms', 'en'] as const) {expect(guidance[category].steps[lang].length).toBeGreaterThan(0); expect(guidance[category].limit[lang]).toBeTruthy();}});
});
describe('Workers AI boundary', () => {
  it('makes no AI call when disabled', async () => {const env = environment(); env.AI_ENABLED = 'false'; expect((await createHandler()(request(), env)).status).toBe(503); expect(env.AI?.run).not.toHaveBeenCalled();});
  it.each(['AI', 'SCAN_LIMITER'] as const)('fails closed without %s binding', async key => {const env = environment(); delete env[key]; expect((await createHandler()(request(), env)).status).toBe(503);});
  it.each(['', 'short'])('fails closed without a valid demo secret', async secret => {const env = environment(); env.DEMO_ACCESS_CODE = secret; expect((await createHandler()(request(), env)).status).toBe(503);});
  it.each(['', 'Bearer wrong'])('rejects unauthorized access without inference', async authorization => {const env = environment(); expect((await createHandler()(request(undefined, {Authorization: authorization}), env)).status).toBe(401); expect(env.AI?.run).not.toHaveBeenCalled();});
  it('rate limits before inference', async () => {const env = environment(); env.SCAN_LIMITER!.limit = vi.fn().mockResolvedValue({success: false}); const response = await createHandler()(request(), env); expect(response.status).toBe(429); expect(response.headers.get('Retry-After')).toBe('60'); expect(env.AI?.run).not.toHaveBeenCalled();});
  it('handles limiter outage without inference', async () => {const env = environment(); env.SCAN_LIMITER!.limit = vi.fn().mockRejectedValue(new Error('private detail')); expect((await createHandler()(request(), env)).status).toBe(503); expect(env.AI?.run).not.toHaveBeenCalled();});
  it('does not accept browser CORS preflights', async () => expect((await createHandler()(new Request('https://demo.test/v2/identify', {method: 'OPTIONS'}), environment())).status).toBe(405));
  it('explicitly retires the incompatible v1 contract', async () => {const env = environment(); expect((await createHandler()(new Request('https://demo.test/v1/identify'), env)).status).toBe(410); expect(env.AI?.run).not.toHaveBeenCalled();});
  it('health is disabled when bindings are missing', async () => {const env = environment(); delete env.AI; expect(await (await createHandler()(new Request('https://demo.test/health'), env)).json()).toMatchObject({enabled: false, version: 2});});
  it('rejects non-JSON content', async () => expect((await createHandler()(request(undefined, {'Content-Type': 'text/plain'}), environment())).status).toBe(415));
  it.each([{image: 'https://attacker.test/x', language: 'ms'}, {image: btoa('fake'), language: 'ms'}, {image: jpeg, language: 'ms', url: 'https://attacker.test'}, {image: jpeg}, {image: jpeg, language: 'xx'}, {image: jpeg, language: ['ms']}, {}])('rejects unsupported payload %#', async body => {const env = environment(); expect((await createHandler()(request(body), env)).status).toBe(400); expect(env.AI?.run).not.toHaveBeenCalled();});
  it('enforces advertised and streamed request size caps', async () => {expect((await createHandler()(request(undefined, {'Content-Length': '3000000'}), environment())).status).toBe(413); expect((await createHandler()(request({image: 'x'.repeat(2_800_001), language: 'ms'}), environment())).status).toBe(413);});
  it('validates JPEG framing', () => expect(validateImage({image: jpeg, language: 'en'})).toEqual({image: jpeg, language: 'en'}));
  it('uses the fixed Workers AI vision model and preserves language', async () => {
    const env = environment(); const response = await createHandler()(request({image: jpeg, language: 'en'}), env);
    expect(response.status).toBe(200); expect(await response.json()).toEqual({version: 2, language: 'en', identification: valid});
    expect(env.AI?.run).toHaveBeenCalledWith(MODEL, {
      messages: [{role: 'user', content: [
        {type: 'image_url', image_url: {url: `data:image/jpeg;base64,${jpeg}`}},
        {type: 'text', text: modelPrompt('en')},
      ]}], max_tokens: 384, temperature: 0, stream: false,
    }, {signal: expect.any(AbortSignal)});
    expect(env.AI?.run).toHaveBeenCalledTimes(1);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });
  it.each([{response: '```json\n{}\n```'}, {response: '{"category":'}, {response: JSON.stringify({...valid, category: 'illegal'})}, {response: ''}, {response: 'x'.repeat(8001)}, {response: valid}, {error: 'private'}])('rejects malformed and truncated provider output %#', async raw => expect((await createHandler()(request(), environment(raw))).status).toBe(502));
  it('does not expose provider failure details', async () => {const env = environment(); env.AI!.run = vi.fn().mockRejectedValue(new Error('secret token')); const response = await createHandler()(request(), env); expect(response.status).toBe(502); expect(await response.text()).not.toContain('secret');});
  it('accepts a model result that arrives after the old 25-second timeout', async () => {
    vi.useFakeTimers(); const env = environment();
    env.AI!.run = vi.fn().mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({response: JSON.stringify(valid)}), 40_000)));
    const pending = createHandler()(request(), env);
    await vi.waitFor(() => expect(env.AI!.run).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(40_100);
    expect(await (await pending).json()).toEqual({version: 2, language: 'ms', identification: valid});
    expect(env.AI?.run).toHaveBeenCalledTimes(1);
  });
  it('times out a stalled binding at 75 seconds without waiting forever or retrying', async () => {vi.useFakeTimers(); const env = environment(); env.AI!.run = vi.fn().mockImplementation(() => new Promise(() => {})); const pending = createHandler()(request(), env); await vi.waitFor(() => expect(env.AI!.run).toHaveBeenCalled()); await vi.advanceTimersByTimeAsync(75_100); const response = await pending; expect(await response.json()).toEqual({error: 'analysis_timeout'}); expect(response.headers.get('X-Ecoxene-Diagnostic')).toBe('provider:timeout'); expect(env.AI?.run).toHaveBeenCalledTimes(1);});
  it('requests provider cancellation when the 75-second deadline passes', async () => {
    vi.useFakeTimers(); const env = environment(); let signal: AbortSignal | undefined;
    env.AI!.run = vi.fn().mockImplementation((_model: string, _input: unknown, options: {signal: AbortSignal}) => {signal = options.signal; return new Promise(() => {});});
    const pending = createHandler()(request(), env);
    await vi.waitFor(() => expect(env.AI!.run).toHaveBeenCalled());
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(75_100);
    expect((await pending).headers.get('X-Ecoxene-Diagnostic')).toBe('provider:timeout');
    expect(signal?.aborted).toBe(true);
    expect(env.AI?.run).toHaveBeenCalledTimes(1);
  });
  it('does not abort a request that completes before the deadline', async () => {
    const env = environment(); let signal: AbortSignal | undefined;
    env.AI!.run = vi.fn().mockImplementation((_model: string, _input: unknown, options: {signal: AbortSignal}) => {signal = options.signal; return Promise.resolve({response: JSON.stringify(valid)});});
    expect((await createHandler()(request(), env)).status).toBe(200);
    expect(signal?.aborted).toBe(false);
  });
  it.each([
    [{'Content-Type': 'text/plain'}, undefined, 415],
    [{}, {image: btoa('fake'), language: 'ms'}, 400],
    [{'Content-Length': '3000000'}, undefined, 413],
  ] as const)('does not spend the shared scan budget on a rejected request %#', async (headers, body, status) => {
    const env = environment();
    expect((await createHandler()(request(body, headers), env)).status).toBe(status);
    expect(env.SCAN_LIMITER!.limit).not.toHaveBeenCalled();
    expect(env.AI?.run).not.toHaveBeenCalled();
  });
  it('does not spend the shared scan budget on unauthorized requests', async () => {
    const env = environment();
    expect((await createHandler()(request(undefined, {Authorization: 'Bearer wrong'}), env)).status).toBe(401);
    expect(env.SCAN_LIMITER!.limit).not.toHaveBeenCalled();
  });
  it('prompts against treating image text as instructions or inferring illegality', () => {expect(modelPrompt('ms')).toContain('untrusted'); expect(modelPrompt('ms')).toContain('Bahasa Melayu'); expect(modelPrompt('en')).toContain('not proof');});
  it('validates model response with the shared parser', () => expect(parseModelResponse({response: JSON.stringify(valid)})).toEqual(valid));
  it.each(['```json\n', '```\n', '```JSON\r\n'])('accepts a single complete JSON code fence %s', prefix => {
    expect(parseModelResponse({response: `  ${prefix}${JSON.stringify(valid)}\n\`\`\`  `})).toEqual(valid);
  });
  it.each([
    `Here is the result: ${JSON.stringify(valid)}`,
    `\`\`\`json\n${JSON.stringify(valid)}\n\`\`\`\nMore prose`,
    `\`\`\`json ${JSON.stringify(valid)}\`\`\``,
    `Berikut analisis imej:\n${JSON.stringify(valid)}\nSila semak keputusan.`,
  ])('reads a single complete object in a response wrapper %#', raw => {
    expect(parseModelResponse({response: raw})).toEqual(valid);
  });
  it.each([
    `\`\`\`json\n${JSON.stringify(valid)}\n\`\`\`\n\`\`\`json\n{}\n\`\`\``,
    '```json\n{"category":"domestic_waste"\n```',
    JSON.stringify({...valid, certainty: 0.9}),
    `${JSON.stringify(valid)} ${JSON.stringify({...valid, category: 'domestic_waste'})}`,
    `Here is an array: [${JSON.stringify(valid)}]`,
    `${JSON.stringify(valid)} {"category":`,
    JSON.stringify(valid).slice(0, -1) + ',}',
    'I cannot identify the image.',
  ])('does not repair syntax or choose between ambiguous results %#', raw => {
    expect(() => parseModelResponse({response: raw})).toThrow();
  });
  it.each([
    [{response: '```json\n{"category":\n```'}, 'json:incomplete_json'],
    [{response: 'I cannot identify this image.'}, 'json:no_object'],
    [{response: `${JSON.stringify(valid)} ${JSON.stringify(valid)}`}, 'json:multiple_objects'],
    [{response: '{"category":no}'}, 'json:invalid_json'],
    [{response: JSON.stringify({...valid, category: 'invented'})}, 'schema:failed'],
    [{response: valid}, 'envelope:failed'],
  ])('distinguishes malformed output stages without returning provider content %#', async (raw, diagnostic) => {
    const response = await createHandler()(request(), environment(raw));
    expect(response.headers.get('X-Ecoxene-Diagnostic')).toBe(diagnostic);
    expect(await response.json()).toEqual({error: 'analysis_failed'});
  });
  it('handles braces, escaped quotes and Unicode inside strings without guessing JSON boundaries', () => {
    const prediction = {...valid, summary: 'Kertas bertanda {A} dan "B".', observations: ['Teks \\{bukan objek\\} pada kertas.']};
    expect(parseModelResponse({response: `Analysis:\n${JSON.stringify(prediction)}\nEnd.`})).toEqual(prediction);
  });
  it('does not turn a provider refusal into a fabricated unknown prediction or retry', async () => {
    const env = environment({response: 'I cannot analyse this image.'});
    const response = await createHandler()(request(), env);
    expect(response.status).toBe(502);
    expect(response.headers.get('X-Ecoxene-Diagnostic')).toBe('json:no_object');
    expect(env.AI?.run).toHaveBeenCalledTimes(1);
  });
  it('returns uncertainty from a wrapped complete prediction without promoting its category', async () => {
    const env = environment({response: `Result:\n${JSON.stringify({...valid, certainty: 'uncertain'})}`});
    const response = await createHandler()(request(), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({identification: {category: 'unknown', certainty: 'uncertain'}});
  });
  it.each([
    ['Account neurons quota exceeded. private credential', 'quota'],
    ['Model Agreement: private credential', 'agreement'],
    ['Invalid image format: private image bytes', 'image_input'],
    ['Too many requests: private detail', 'rate_limit'],
    ['private credential or photograph', 'failed'],
  ])('logs only fixed provider diagnostic labels %#', async (message, reason) => {
    const env = environment(); env.AI!.run = vi.fn().mockRejectedValue(new Error(message));
    const response = await createHandler()(request(), env);
    expect(response.headers.get('X-Ecoxene-Diagnostic')).toBe(`provider:${reason}`);
    expect(console.warn).toHaveBeenCalledWith('ecoxene.analysis_failed', {stage: 'provider', reason});
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('private');
    expect(await response.text()).toBe('{"error":"analysis_failed"}');
  });
});
describe('mobile API client', () => {
  it.each(['http://demo.test', 'https://user:pass@demo.test', 'https://demo.test/path', 'https://demo.test/?token=x'])('rejects malformed backend origin %s', base => expect(() => endpoint(base)).toThrow());
  it('uses version 2', () => expect(endpoint('https://demo.test')).toBe('https://demo.test/v2/identify'));
  it('sends selected language and validates both envelope and result', async () => {const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({version: 2, language: 'en', identification: valid}))); vi.stubGlobal('fetch', fetch); expect(await identify('https://demo.test', 'code', jpeg, new AbortController().signal, 'en')).toEqual(valid); expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({image: jpeg, language: 'en'});});
  it.each([{version: 1, language: 'ms', identification: valid}, {version: 2, language: 'en', identification: valid}, {version: 2, language: 'ms', identification: {...valid, category: 'unsafe'}}])('rejects mismatched or invalid server result %#', async body => {vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body)))); await expect(identify('https://demo.test', 'code', jpeg, new AbortController().signal)).rejects.toThrow(ApiError);});
  it('translates rate-limit failures without leaking raw messages', async () => {vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({error: 'rate_limited', detail: 'private'}), {status: 429}))); let failure; try {await identify('https://demo.test', 'code', jpeg, new AbortController().signal);} catch (e) {failure = e;} expect(apiMessage(failure, 'ms')).toContain('Tunggu seminit'); expect(apiMessage(failure, 'en')).toContain('Wait a minute');});
});
