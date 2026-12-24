import { measureCore } from '../tools/build/debian-os/image.mjs';

// ARM64 EROFS and UKI bytes measured on the trimmed disk build in #6.
const limits = { plain: 249_224_704, daemon: 288_239_616 };
const [variant, slot, boot, target = 'arm64'] = process.argv.slice(2);
try {
  if (!Object.hasOwn(limits, variant)) throw new Error('Expected a plain or daemon build');
  const { architecture, coreBytes } = measureCore(slot, boot);
  if (architecture !== (target === 'x86-64' ? 'amd64' : target)) {
    throw new Error(`Boot image architecture does not match ${target}`);
  }
  // Only ARM64 has a measured baseline. A measurement policy can impose
  // a stricter ceiling or supply one for x86-64.
  const limit = limits[variant];
  if (architecture === 'arm64' && coreBytes > limit) {
    throw new Error(`ARM64 ${variant}: Core is ${coreBytes} bytes, above its ${limit}-byte limit`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
