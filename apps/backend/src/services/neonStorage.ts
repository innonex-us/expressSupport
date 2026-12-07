import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env } from "../config/env.js";

/**
 * Neon Object Storage service using S3-compatible API with path-style addressing.
 */
export class NeonStorageService {
  private client: S3Client | null = null;
  readonly bucket: string;

  constructor(bucket = env.NEON_STORAGE_BUCKET) {
    this.bucket = bucket;
    if (
      env.AWS_ACCESS_KEY_ID &&
      env.AWS_SECRET_ACCESS_KEY &&
      env.AWS_ENDPOINT_URL_S3 &&
      env.AWS_REGION
    ) {
      this.client = new S3Client({
        region: env.AWS_REGION,
        endpoint: env.AWS_ENDPOINT_URL_S3,
        credentials: {
          accessKeyId: env.AWS_ACCESS_KEY_ID,
          secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
        },
        forcePathStyle: true,
      });
    }
  }

  isConfigured(): boolean {
    return Boolean(this.client);
  }

  private assertClient(): S3Client {
    if (!this.client) {
      throw new Error(
        "Neon Object Storage is not configured (AWS_ENDPOINT_URL_S3 / AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_REGION missing).",
      );
    }
    return this.client;
  }

  async uploadObject(
    key: string,
    body: Buffer | Uint8Array | string,
    contentType = "application/octet-stream",
  ): Promise<{ bucket: string; key: string; etag?: string }> {
    const client = this.assertClient();
    const res = await client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
    return { bucket: this.bucket, key, etag: res.ETag };
  }

  async getObjectText(key: string): Promise<{
    key: string;
    contentType: string;
    body: string;
  }> {
    const client = this.assertClient();
    const res = await client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
    const bytes = await res.Body?.transformToByteArray();
    return {
      key,
      contentType: res.ContentType ?? "application/octet-stream",
      body: bytes ? Buffer.from(bytes).toString("utf8") : "",
    };
  }

  async getPresignedDownloadUrl(
    key: string,
    expiresIn = 3600,
  ): Promise<string> {
    const client = this.assertClient();
    return getSignedUrl(
      client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn },
    );
  }

  async listObjects(prefix = ""): Promise<
    Array<{ key: string; size: number; lastModified: string | null }>
  > {
    const client = this.assertClient();
    const res = await client.send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix || undefined,
        MaxKeys: 100,
      }),
    );
    return (res.Contents ?? []).map((obj) => ({
      key: obj.Key ?? "",
      size: obj.Size ?? 0,
      lastModified: obj.LastModified ? obj.LastModified.toISOString() : null,
    }));
  }

  async deleteObject(key: string): Promise<void> {
    const client = this.assertClient();
    await client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
  }
}
