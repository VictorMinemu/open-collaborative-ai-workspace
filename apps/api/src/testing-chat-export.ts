import { GetObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { createObjectStorage, s3Client } from "./modules/artifact";
import { startSandboxStack } from "./testing-sandbox";
import { startTestStorage, TEST_BUCKET } from "./testing-storage";

/** One real test bucket per disposable world. Never write fixtures to a configured operator bucket. */
export async function startExportWorld() {
  const test = await startTestStorage();
  const world = await startSandboxStack({ env: test.env }).catch(async (e) => {
    await test.stop();
    throw e;
  });
  const s3 = s3Client(test.endpoint, "garage", {
    accessKeyId: test.env.OCW_S3_ACCESS_KEY_ID!,
    secretAccessKey: test.env.OCW_S3_SECRET_ACCESS_KEY!,
  });
  const core = world.stack.built.core;
  const storage = createObjectStorage(core.env, core.secretStore);
  const owner = { organizationId: world.orgA, userId: world.samId };
  const keys = async () =>
    (
      (
        await s3.send(
          new ListObjectsV2Command({
            Bucket: TEST_BUCKET,
            Prefix: `org/${world.orgA}/saved/${world.samId}/`,
          }),
        )
      ).Contents ?? []
    )
      .map((x) => x.Key)
      .sort();
  const read = async (id: string) =>
    Buffer.from(
      await (
        await s3.send(
          new GetObjectCommand({
            Bucket: TEST_BUCKET,
            Key: `org/${world.orgA}/saved/${world.samId}/${id}/v1`,
          }),
        )
      ).Body!.transformToByteArray(),
    );
  return {
    ...world,
    ctx: { core, storage },
    owner,
    keys,
    read,
    async stop() {
      s3.destroy();
      try {
        await world.stop();
      } finally {
        await test.stop();
      }
    },
  };
}
