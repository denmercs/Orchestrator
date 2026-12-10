export function pick(n) {
  if (n > 0) {
    return "positive";
  }
  return "other";
}

export function sign(n) {
  if (n > 0) {
    return 1;
  } else {
    return -1;
  }
}

export function never() {
  if (Date.now() > 0) {
    return 1;
  }
  return 2;
}
