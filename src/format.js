// Formatting shared by emails, pages and the client page.
const money = (n, c = 'USD') => {
  try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: c }).format(n); }
  catch { return `${c} ${Number(n).toFixed(2)}`; }
};
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
module.exports = { money, plural };
