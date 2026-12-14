// Small in-memory rate limiter: enough for one server. limit(key) returns true once a key is over.
function limiter({ windowMs, max }) {
  const hits = new Map();
  return function limited(key) {
    const now = Date.now();
    const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 10000) for (const [k, v] of hits) if (now - v[v.length - 1] > windowMs) hits.delete(k);
    return recent.length > max;
  };
}

module.exports = { limiter };
