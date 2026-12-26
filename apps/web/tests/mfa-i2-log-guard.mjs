/**
 * Test-only streaming exact-byte secret detection. Retains at most the longest
 * needle minus one byte per channel, reports only synthetic category IDs.
 * Does not prove absence of transformations/unknown secrets.
 */

/** @param {{id:string,value:string}[]} needles Explicit fixture secret categories.
 * @returns {{observe:Function,result:Function}} stream scanner and safe summary.
 */
export function createLogGuard(needles) {
  if (!Array.isArray(needles) || needles.length === 0) throw new Error('I2 invalid log needles');
  const ids = new Set(), values = [];
  for (const item of needles) {
    if (!item || typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(item.id) ||
        ids.has(item.id) || typeof item.value !== 'string' || !item.value ||
        Buffer.byteLength(item.value) > 65536) throw new Error('I2 invalid log needle');
    ids.add(item.id); values.push({ id: item.id, bytes: Buffer.from(item.value) });
  }
  const keep = Math.max(...values.map(item => item.bytes.length)) - 1;
  const tails = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }, matched = new Set();
  return {
    observe(channel, chunk) {
      if ((channel !== 'stdout' && channel !== 'stderr') || !Buffer.isBuffer(chunk)) throw new Error('I2 invalid log chunk');
      const input = Buffer.concat([tails[channel], chunk]);
      for (const item of values) if (input.includes(item.bytes)) matched.add(item.id);
      tails[channel] = Buffer.from(input.subarray(Math.max(0, input.length - keep)));
    },
    result() { return { pass: matched.size === 0, matchedIds: [...matched].sort() }; },
  };
}
