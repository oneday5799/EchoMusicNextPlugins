// Shared KV stand-in carrying the host's real storage walls.
//
// A bare `Map` lets a plugin write a 4 MiB value or a 900-character key and the
// suite stays green, while EchoPluginIo rejects both with `InvalidArgument` and
// the user sees a cache that never persists. Every webdav storage-backed test
// should therefore go through this instead of an unguarded Map; the messages
// below are the host's own so a failure reads like the plugin log.
//
// Transcribed from EchoMusicNext/modules/EchoMusic/PluginSdk/EchoPluginIo.cpp:
//   :117  every storage command answers `Busy` while the host snapshots a backup
//   :118-122 key length measured in UTF-16 units, 1..512, else InvalidArgument
//   :123-129 serialized size of QJsonDocument({value: <json>}).toJson(Compact)
//            above 1024*1024 → "Stored value exceeds 1 MiB"
import { Buffer } from 'node:buffer';

export const HOST_KEY_MAX = 512;
export const HOST_VALUE_MAX = 1024 * 1024;

/** QString::length() counts UTF-16 code units, so an astral-plane character
 * costs two and a key built from emoji or CJK grows faster than `length` in
 * some other languages would suggest. */
export function hostKeyProblem(key) {
  if (typeof key !== 'string') return 'Storage key must contain 1..512 characters';
  if (key.length < 1 || key.length > HOST_KEY_MAX)
    return 'Storage key must contain 1..512 characters';
  return '';
}

/** What the host measures: the compact JSON of `{"value": …}` in UTF-8 bytes. */
export function hostValueBytes(value) {
  return Buffer.byteLength(JSON.stringify({ value }), 'utf8');
}

export function hostValueProblem(value) {
  return hostValueBytes(value) > HOST_VALUE_MAX ? 'Stored value exceeds 1 MiB' : '';
}

/**
 * @param {Map} store backing map; only accepted writes land here
 * @param {new () => object} OperationClass the suite's FakeOperation
 * @param {{log?: Array, failWrite?: (key: string, value: unknown) => ({code?: string, message: string}|null)}} [options]
 */
export function makeHostKvIo(store, OperationClass, options = {}) {
  const { log, failWrite } = options;
  const keyProblem = (key) => hostKeyProblem(key);
  const failing = (op, failure) => {
    op.reject(failure.message, failure.code || 'InvalidArgument');
    return op;
  };
  return {
    readValue(key) {
      const op = new OperationClass();
      if (log) log.push({ op: 'read', key });
      const invalid = keyProblem(key);
      if (invalid) {
        op.reject(invalid, 'InvalidArgument');
        return op;
      }
      const failure = failWrite ? failWrite(key, store.get(key)) : null;
      if (failure) return failing(op, failure);
      op.resolve(store.has(key) ? store.get(key) : undefined);
      return op;
    },
    writeValue(key, value) {
      const op = new OperationClass();
      if (log) log.push({ op: 'write', key });
      const invalid = keyProblem(key);
      if (invalid) {
        op.reject(invalid, 'InvalidArgument');
        return op;
      }
      // Both readings are enforced: the byte count is the host's, the JS length
      // is the cheap guard a plugin author reasons with, and a CJK library is
      // the case where the two disagree.
      const oversized =
        JSON.stringify({ value }).length > HOST_VALUE_MAX || hostValueProblem(value) !== '';
      if (oversized) {
        op.reject('Stored value exceeds 1 MiB', 'InvalidArgument');
        return op;
      }
      const failure = failWrite ? failWrite(key, value) : null;
      if (failure) return failing(op, failure);
      store.set(key, value);
      op.resolve(undefined);
      return op;
    },
    removeValue(key) {
      const op = new OperationClass();
      if (log) log.push({ op: 'remove', key });
      const invalid = keyProblem(key);
      if (invalid) {
        op.reject(invalid, 'InvalidArgument');
        return op;
      }
      const failure = failWrite ? failWrite(key, undefined) : null;
      if (failure) return failing(op, failure);
      store.delete(key);
      op.resolve(undefined);
      return op;
    },
  };
}
