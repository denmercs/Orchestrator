export function early(n) {
  if (n < 0) return "neg";
  const x = n > 5 ? "big" : "small";
  return x;
}
