// Fixture change for the live review eval: the loop bound is one too large,
// so the last iteration adds `undefined` and the sum is NaN.
export function sum(values) {
  let total = 0;
  for (let index = 0; index <= values.length; index += 1) {
    total += values[index];
  }
  return total;
}
