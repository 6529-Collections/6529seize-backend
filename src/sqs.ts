import {
  ChangeMessageVisibilityCommand,
  GetQueueUrlCommand,
  type MessageAttributeValue,
  SendMessageCommand,
  type SendMessageCommandOutput,
  SQSClient
} from '@aws-sdk/client-sqs';
import { env } from './env';
import { Logger } from './logging';

export const DEFAULT_MESSAGE_GROUP_ID = 'default';

export class SQS {
  private readonly logger = Logger.get(this.constructor.name);
  private client: SQSClient;
  private readonly queueUrlCache = new Map<string, string>();
  private readonly queueUrlInFlight = new Map<string, Promise<string>>();

  private getClient() {
    if (!this.client) {
      this.client = new SQSClient({
        region: env.getStringOrThrow('AWS_REGION')
      });
    }
    return this.client;
  }

  async send({
    message,
    queue,
    messageGroupId,
    delaySeconds,
    messageAttributes,
    abortSignal
  }: {
    message: any;
    queue: string;
    messageGroupId?: string;
    delaySeconds?: number;
    messageAttributes?: Record<string, MessageAttributeValue>;
    abortSignal?: AbortSignal;
  }): Promise<SendMessageCommandOutput> {
    const needsMessageGroupId = queue.endsWith('.fifo');
    const resolvedMessageGroupId =
      messageGroupId ?? (needsMessageGroupId ? DEFAULT_MESSAGE_GROUP_ID : null);
    const response = await this.getClient().send(
      new SendMessageCommand({
        QueueUrl: queue,
        MessageBody: JSON.stringify(message),
        ...(messageAttributes ? { MessageAttributes: messageAttributes } : {}),
        ...(typeof delaySeconds === 'number'
          ? { DelaySeconds: delaySeconds }
          : {}),
        ...(resolvedMessageGroupId && {
          MessageGroupId: resolvedMessageGroupId
        })
      }),
      abortSignal ? { abortSignal } : undefined
    );
    this.logger.info(
      `Sent SQS message ${response.MessageId} to queue ${queue}  Message sent: ${response.MessageId}`
    );
    return response;
  }

  async changeVisibility({
    queueName,
    receiptHandle,
    timeoutSeconds
  }: {
    queueName: string;
    receiptHandle: string;
    timeoutSeconds: number;
  }): Promise<void> {
    const queueUrl = await this.getQueueUrl(queueName);
    await this.getClient().send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: receiptHandle,
        VisibilityTimeout: timeoutSeconds
      }),
      { abortSignal: AbortSignal.timeout(5000) }
    );
  }

  async sendToQueueName({
    message,
    queueName,
    messageGroupId,
    delaySeconds,
    messageAttributes,
    abortSignal
  }: {
    message: any;
    queueName: string;
    messageGroupId?: string;
    delaySeconds?: number;
    messageAttributes?: Record<string, MessageAttributeValue>;
    abortSignal?: AbortSignal;
  }) {
    abortSignal?.throwIfAborted();
    const queueUrl = await this.getQueueUrl(queueName);
    // Queue URL lookup is shared with other callers; do not cancel it, but never
    // start a write after this caller's budget expired during the lookup.
    abortSignal?.throwIfAborted();
    await this.send({
      message,
      queue: queueUrl,
      messageGroupId,
      delaySeconds,
      messageAttributes,
      abortSignal
    });
  }

  private async getQueueUrl(queueName: string): Promise<string> {
    const cached = this.queueUrlCache.get(queueName);
    if (cached) {
      return cached;
    }

    const inFlight = this.queueUrlInFlight.get(queueName);
    if (inFlight) {
      return await inFlight;
    }

    const request = (async () => {
      try {
        const response = await this.getClient().send(
          new GetQueueUrlCommand({
            QueueName: queueName
          })
        );
        if (!response.QueueUrl) {
          throw new Error(`Queue URL not found for queue ${queueName}`);
        }

        this.queueUrlCache.set(queueName, response.QueueUrl);
        return response.QueueUrl;
      } finally {
        this.queueUrlInFlight.delete(queueName);
      }
    })();

    this.queueUrlInFlight.set(queueName, request);
    return await request;
  }
}

export const sqs = new SQS();
