// The one helper the generated models in ./models import.

// One loop: typescript-fetch's version spread the map so far into a new one for
// every key, which took 193 s to type the results of a 6,546-member rack.
export function mapValues(data: any, fn: (item: any) => any) {
  const mapped: { [key: string]: any } = {};
  for (const key of Object.keys(data)) {
    // A key is a name from the model; "__proto__" must stay a key.
    Object.defineProperty(mapped, key, {
      value: fn(data[key]),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return mapped;
}
