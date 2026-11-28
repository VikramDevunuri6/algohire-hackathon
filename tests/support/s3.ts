import { S3ObjectStore } from '../../services/certificate/src/storage.js';

export const S3_ENDPOINT = process.env.TEST_S3_ENDPOINT ?? 'http://localhost:8333';

/** Real S3-compatible store (SeaweedFS from compose). Keys are UUID-based so tests never collide. */
export async function testStore(): Promise<S3ObjectStore> {
  const s = new S3ObjectStore('skillpass-test', { endpoint: S3_ENDPOINT, accessKeyId: 'skillpass', secretAccessKey: 'skillpass-dev-secret' });
  await s.ensureBucket();
  return s;
}
