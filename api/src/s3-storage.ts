import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export function createS3Storage(bucket: string, region: string) {
  const client = new S3Client({ region });
  const object = (id: string) => ({ Bucket: bucket, Key: 'documents/' + id });

  return {
    async put(id: string, data: Buffer, mime: string) {
      await client.send(new PutObjectCommand({
        ...object(id),
        Body: data,
        ContentType: mime,
        ServerSideEncryption: 'AES256',
        IfNoneMatch: '*',
      }));
    },
    async get(id: string) {
      const response = await client.send(new GetObjectCommand(object(id)));
      if (!response.Body) throw new Error('The stored document has no content.');
      return Buffer.from(await response.Body.transformToByteArray());
    },
    async remove(id: string) {
      await client.send(new DeleteObjectCommand(object(id)));
    },
  };
}
