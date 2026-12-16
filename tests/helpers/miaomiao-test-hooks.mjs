export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('.') && !/\.[a-z0-9]+$/i.test(specifier)) {
    try {
      return await nextResolve(specifier + '.ts', context);
    } catch {
      // Fall through to normal ESM resolution (including directory/package cases).
    }
  }
  return nextResolve(specifier, context);
}
