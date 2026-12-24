import { measureCore } from '../tools/build/debian-os/image.mjs';

// ARM64 EROFS and UKI bytes measured on the trimmed disk build in #6.
const limits = { plain: 249_224_704, daemon: 288_239_616 };
const [variant, slot, boot] = process.argv.slice(2);
try {
  if (!Object.hasOwn(limits, variant)) throw new Error('Expected a plain or daemon build');
  const { architecture, coreBytes } = measureCore(slot, boot);
  if (architecture !== 'arm64') throw new Error('Boot image architecture does not match arm64');
  const limit = limits[variant];
  if (coreBytes > limit) {
    throw new Error(`ARM64 ${variant}: Core is ${coreBytes} bytes, above its ${limit}-byte limit`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
