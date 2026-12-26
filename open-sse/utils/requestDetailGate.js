// Lets chat paths skip building request details while observability is off,
// without importing the DB layer. The details repo registers the real check;
// with none registered the answer is "enabled", and saveRequestDetail still
// applies its own setting.
let check = null;

export function registerRequestDetailGate(fn) {
  check = fn;
}

export async function isRequestDetailEnabled() {
  return check ? check() : true;
}
