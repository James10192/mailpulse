import { prisma } from "@/lib/prisma";
import { isSerializationFailure, isUniqueConstraintViolation } from "@/lib/prisma-errors";
import { convexServer } from "@/lib/convex-server";
import { api } from "../../../convex/_generated/api";
import type { z } from "zod";
import type { MessageStatus, Prisma } from "@/generated/prisma";
import {
  createMessageSchema,
  toChannel,
  toContentType,
  toRecipientType,
} from "./schemas";
import { serializeMessage } from "./serializers";
import { emitWebhookEvent } from "./webhooks";
import { toPrismaJson } from "./json";
import { normalizeContactPhone } from "@/lib/phone-numbers";
import { requestHash } from "./idempotency";
import { ownsAnnouncementAttemptReplay } from "./announcement-retry-gate";
import { dispatchQueuedMessage, type MailPulseMessageOrganization } from "./message-direct-dispatch";
import { responseForMessage, type ApiMessageResponse } from "./message-response";
import { canReceiveChannel } from "./consent";
import {
  CONSENT_REFUSED_CODE,
  CONSENT_REFUSED_MESSAGE,
  messageRouting,
  recipientRefusedApplicationNumber,
  resolveWhatsAppSender,
  SENDER_UNAVAILABLE_CODE,
  SENDER_UNAVAILABLE_MESSAGE,
  type WhatsAppSender,
} from "@/lib/messaging/whatsapp-sender";
export { responseForMessage, responseForSerializedMessage, type MessageDispatchState } from "./message-response";

type CreateMessageInput = z.infer<typeof createMessageSchema>;

const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;
const IDEMPOTENCY_TRANSACTION_MAX_RETRIES = 3;

export async function createCommunicationMessage(params: CreateCommunicationMessageParams) {
  const message = await createMessageRecord(prisma, params, await resolveMessageSender(params));
  return dispatchAndPublishMessage(message.id, params.organization, params.defaultEmailSenderId ?? null);
}

type CreateCommunicationMessageParams = {
  organizationId: string;
  origin: "API" | "PLATFORM" | "CAMPAIGN";
  organization?: MailPulseMessageOrganization;
  input: CreateMessageInput;
  idempotencyKey?: string | null;
  defaultEmailSenderId?: string | null;
  /** The API key that submitted the message; absent outside the public API. */
  apiKeyId?: string | null;
  /** The application the key speaks for; its number sends the message. */
  applicationId?: string | null;
};

type MessageDatabase = Pick<Prisma.TransactionClient,
  "contact" | "conversation" | "communicationTemplate" | "communicationMessage" | "idempotencyRecord">;

export type IdempotentMessageResult =
  | { type: "created"; response: ApiMessageResponse; statusCode: number; messageId: string }
  | { type: "replay"; response: unknown; statusCode: number; messageId: string | null }
  | { type: "conflict"; response: IdempotencyConflictResponse; statusCode: 409; messageId: null };

export type IdempotencyConflictResponse = {
  error: "Idempotency key was already used with a different request body.";
  code: "idempotency_key_reused";
};

const idempotencyConflictResponse: IdempotencyConflictResponse = {
  error: "Idempotency key was already used with a different request body.",
  code: "idempotency_key_reused",
};

/**
 * Persists the idempotency claim, message and replay response together. Provider
 * calls intentionally happen after this transaction: an interrupted request can
 * be replayed without ever creating or sending a second message.
 */
export async function createIdempotentCommunicationMessage(params: CreateCommunicationMessageParams & {
  idempotencyKey: string;
  method: string;
  path: string;
  requestBody: unknown;
}): Promise<IdempotentMessageResult> {
  const expectedRequestHash = requestHash(params.requestBody);
  const replay = await findStoredMessageResponse(params, expectedRequestHash);
  if (replay) return replay;
  const sender = await resolveMessageSender(params);

  for (let attempt = 0; attempt < IDEMPOTENCY_TRANSACTION_MAX_RETRIES; attempt += 1) {
    try {
      return await prisma.$transaction(async (tx) => {
        const existing = await tx.idempotencyRecord.findUnique({
          where: {
            organizationId_key_method_path: {
              organizationId: params.organizationId,
              key: params.idempotencyKey,
              method: params.method,
              path: params.path,
            },
          },
        });
        if (existing) {
          return storedIdempotentMessageResult(tx, existing, params, expectedRequestHash);
        }

        const message = await createMessageRecord(tx, params, sender);
        const response = responseForMessage(message);
        await tx.idempotencyRecord.create({
          data: {
            organizationId: params.organizationId,
            key: params.idempotencyKey,
            method: params.method,
            path: params.path,
            requestHash: expectedRequestHash,
            statusCode: response.statusCode,
            responseBody: toPrismaJson(response.response),
          },
        });

        return { type: "created", ...response, messageId: message.id };
      }, { isolationLevel: "Serializable" });
    } catch (error) {
      if (isSerializationFailure(error) && attempt < IDEMPOTENCY_TRANSACTION_MAX_RETRIES - 1) continue;
      if (!isUniqueConstraintViolation(error)) throw error;

      // A competing request may have committed the claim while this transaction
      // was rolling back. If an older interrupted request left only a message,
      // rebuild its missing replay record from that durable message instead.
      const resolved = await recoverIdempotentMessageResponse(params, expectedRequestHash);
      if (resolved) return resolved;
      throw error;
    }
  }

  throw new Error("Idempotency transaction retries exhausted.");
}

export async function dispatchIdempotentCommunicationMessage(params: {
  messageId: string;
  organizationId: string;
  organization?: MailPulseMessageOrganization;
  defaultEmailSenderId?: string | null;
  /** A replay resumes a message still waiting for its dispatch, and announces nothing else. */
  replay: boolean;
}) {
  return dispatchAndPublishMessage(params.messageId, params.organization, params.defaultEmailSenderId ?? null, params.replay);
}

export async function storeIdempotentCommunicationMessageResponse(params: {
  organizationId: string;
  idempotencyKey: string;
  method: string;
  path: string;
  messageId: string;
}) {
  const message = await prisma.communicationMessage.findUniqueOrThrow({ where: { id: params.messageId } });
  const response = responseForMessage(message);
  await prisma.idempotencyRecord.update({
    where: {
      organizationId_key_method_path: {
        organizationId: params.organizationId,
        key: params.idempotencyKey,
        method: params.method,
        path: params.path,
      },
    },
    data: {
      statusCode: response.statusCode,
      responseBody: toPrismaJson(response.response),
    },
  });
  return response;
}

type MessageSender = { sender: WhatsAppSender; recipientRefused: boolean } | null;

/**
 * Only WhatsApp has more than one identity to choose from; null for the other
 * channels. Resolved before the idempotency transaction, which reads nothing
 * outside the message tables.
 */
async function resolveMessageSender(params: CreateCommunicationMessageParams): Promise<MessageSender> {
  if (toChannel(params.input.channel) !== "WHATSAPP") return null;
  const applicationId = params.applicationId ?? null;
  const sender = await resolveWhatsAppSender(params.organizationId, applicationId, params.input.sender_id);
  const recipientRefused = sender.kind === "account" && applicationId !== null && await recipientRefusedApplicationNumber({
    organizationId: params.organizationId,
    applicationId,
    providerAccountId: sender.account.id,
    recipient: normalizeContactPhone(params.input.recipient.value.trim()),
  });
  return { sender, recipientRefused };
}

async function createMessageRecord(db: MessageDatabase, params: CreateCommunicationMessageParams, resolved: MessageSender) {
  const channel = toChannel(params.input.channel);
  const recipientType = toRecipientType(params.input.recipient.type);
  const rawRecipientValue = params.input.recipient.value.trim();
  const recipientValue = recipientType === "PHONE" ? normalizeContactPhone(rawRecipientValue) : rawRecipientValue;
  const contentType = toContentType(params.input.content.type);
  const metadata = params.input.metadata ?? {};
  const externalUserId = typeof metadata.external_user_id === "string" ? metadata.external_user_id : null;
  const externalEventId = typeof metadata.external_event_id === "string" ? metadata.external_event_id : null;
  const externalTenantId = typeof metadata.external_tenant_id === "string" ? metadata.external_tenant_id : null;

  const contact = await findContact(db, params.organizationId, recipientType, recipientValue);
  const conversation = await findOrCreateConversation({
    db,
    organizationId: params.organizationId,
    channel,
    recipientType,
    recipientValue,
    contactId: contact?.id ?? null,
    metadata,
  });

  const template =
    params.input.content.type === "template"
      ? await db.communicationTemplate.findFirst({
          where: {
            organizationId: params.organizationId,
            templateKey: params.input.content.template_key,
            locale: params.input.content.locale,
            channel,
          },
        })
      : null;

  const routing = messageRouting(resolved?.sender ?? null, params.organization);
  const compliance = evaluateCompliance({
    channel,
    contentType,
    whatsappMode: routing.mode,
    serviceWindowExpiresAt: conversation.serviceWindowExpiresAt,
    templateStatus: template?.status ?? null,
  });
  const consentAllowed = canReceiveChannel(contact, channel);
  const outcome = routing.refused
    ? { status: "FAILED" as const, errorCode: SENDER_UNAVAILABLE_CODE, errorMessage: SENDER_UNAVAILABLE_MESSAGE }
    : resolved?.recipientRefused
      ? { status: "FAILED" as const, errorCode: CONSENT_REFUSED_CODE, errorMessage: CONSENT_REFUSED_MESSAGE }
      : consentAllowed
      ? compliance
      : { status: "FAILED" as const, errorCode: "consent_denied", errorMessage: "Le destinataire a refuse les messages sur ce canal." };

  return db.communicationMessage.create({
    data: {
      organizationId: params.organizationId,
      origin: params.origin,
      apiKeyId: params.apiKeyId ?? null,
      applicationId: params.applicationId ?? null,
      senderAccountId: routing.senderAccountId,
      senderSnapshot: routing.senderSnapshot ? toPrismaJson(routing.senderSnapshot) : undefined,
      contactId: contact?.id ?? null,
      conversationId: conversation.id,
      templateId: template?.id ?? null,
      channel,
      recipientType,
      recipientValue,
      contentType,
      text: params.input.content.type === "text" ? params.input.content.text : null,
      templateKey: params.input.content.type === "template" ? params.input.content.template_key : null,
      locale: params.input.content.type === "template" ? params.input.content.locale : null,
      variables: params.input.content.type === "template" ? toPrismaJson(params.input.content.variables ?? {}) : undefined,
      metadata: toPrismaJson(metadata),
      externalUserId,
      externalEventId,
      externalTenantId,
      idempotencyKey: params.idempotencyKey ?? params.input.idempotency_key ?? null,
      status: outcome.status,
      errorCode: outcome.errorCode,
      errorMessage: outcome.errorMessage,
    },
  });
}

/**
 * The first request for a message always announces it, even when it was
 * settled at creation (refused consent, template required). A replay announces
 * only what it moved forward itself, so a message is never announced twice.
 */
async function dispatchAndPublishMessage(
  messageId: string,
  organization: MailPulseMessageOrganization | undefined,
  defaultEmailSenderId: string | null,
  replay = false,
) {
  const { message: dispatchedMessage, claimed } = await dispatchQueuedMessage(messageId, {
    organization,
    defaultEmailSenderId,
  });
  const response = serializeMessage(dispatchedMessage);
  if (replay && !claimed) return response;
  await syncLiveMessage(dispatchedMessage.organizationId, response);
  await emitWebhookEvent({
    organizationId: dispatchedMessage.organizationId,
    type: webhookEventForStatus(dispatchedMessage.status),
    messageId: dispatchedMessage.id,
    data: { message: response },
  });

  return response;
}

type StoredMessageScope = {
  organizationId: string;
  idempotencyKey: string;
  apiKeyId?: string | null;
  applicationId?: string | null;
};

async function findStoredMessageResponse(params: StoredMessageScope & {
  method: string;
  path: string;
}, expectedRequestHash: string) {
  const record = await prisma.idempotencyRecord.findUnique({
    where: {
      organizationId_key_method_path: {
        organizationId: params.organizationId,
        key: params.idempotencyKey,
        method: params.method,
        path: params.path,
      },
    },
  });
  if (!record) return null;
  return storedIdempotentMessageResult(prisma, record, params, expectedRequestHash);
}

async function storedIdempotentMessageResult(
  db: Pick<Prisma.TransactionClient, "communicationMessage">,
  record: { responseBody: Prisma.JsonValue; statusCode: number; requestHash: string },
  params: StoredMessageScope,
  expectedRequestHash: string,
) {
  const { organizationId, idempotencyKey } = params;
  if (record.requestHash !== expectedRequestHash) {
    return { type: "conflict" as const, response: idempotencyConflictResponse, statusCode: 409 as const, messageId: null };
  }
  const message = await db.communicationMessage.findUnique({
    where: { organizationId_idempotencyKey: { organizationId, idempotencyKey } },
    select: {
      id: true, apiKeyId: true, applicationId: true, origin: true, channel: true,
      recipientType: true, recipientValue: true, externalTenantId: true, idempotencyKey: true, metadata: true,
    },
  });
  if (idempotencyKey.startsWith("klassci-v3-")
      && !ownsAnnouncementAttemptReplay(message, idempotencyKey, params.apiKeyId ?? null, params.applicationId ?? null)) {
    return { type: "conflict" as const, response: idempotencyConflictResponse, statusCode: 409 as const, messageId: null };
  }
  return {
    type: "replay" as const,
    response: record.responseBody,
    statusCode: record.statusCode,
    messageId: message?.id ?? null,
  };
}

async function recoverIdempotentMessageResponse(params: CreateCommunicationMessageParams & {
  idempotencyKey: string;
  method: string;
  path: string;
  requestBody: unknown;
}, expectedRequestHash: string) {
  const stored = await findStoredMessageResponse(params, expectedRequestHash);
  if (stored) return stored;

  const message = await prisma.communicationMessage.findUnique({
    where: { organizationId_idempotencyKey: { organizationId: params.organizationId, idempotencyKey: params.idempotencyKey } },
  });
  if (!message) return null;

  // V3 claims and messages are atomic. An orphan cannot prove the original
  // request body or the attempt authorization; quarantine instead of dispatch.
  if (params.idempotencyKey.startsWith("klassci-v3-")) {
    return { type: "conflict" as const, response: idempotencyConflictResponse, statusCode: 409 as const, messageId: null };
  }

  const response = responseForMessage(message);
  try {
    await prisma.idempotencyRecord.create({
      data: {
        organizationId: params.organizationId,
        key: params.idempotencyKey,
        method: params.method,
        path: params.path,
        requestHash: expectedRequestHash,
        statusCode: response.statusCode,
        responseBody: toPrismaJson(response.response),
      },
    });
    return { type: "replay" as const, ...response, messageId: message.id };
  } catch (error) {
    if (!isUniqueConstraintViolation(error)) throw error;
    return findStoredMessageResponse(params, expectedRequestHash);
  }
}

async function findContact(db: MessageDatabase, organizationId: string, recipientType: "EMAIL" | "PHONE", recipientValue: string) {
  if (recipientType === "EMAIL") {
    return db.contact.findFirst({
      where: { organizationId, email: recipientValue.toLowerCase() },
    });
  }

  return db.contact.findFirst({
    where: { organizationId, phone: recipientValue },
  });
}

async function findOrCreateConversation(params: {
  db: MessageDatabase;
  organizationId: string;
  channel: "EMAIL" | "WHATSAPP" | "SMS";
  recipientType: "EMAIL" | "PHONE";
  recipientValue: string;
  contactId: string | null;
  metadata: Record<string, unknown>;
}) {
  const existing = await params.db.conversation.findFirst({
    where: {
      organizationId: params.organizationId,
      channel: params.channel,
      recipientValue: params.recipientValue,
      status: "OPEN",
    },
    orderBy: { updatedAt: "desc" },
  });

  if (existing) return existing;

  return params.db.conversation.create({
    data: {
      organizationId: params.organizationId,
      contactId: params.contactId,
      channel: params.channel,
      recipientType: params.recipientType,
      recipientValue: params.recipientValue,
      metadata: toPrismaJson(params.metadata),
    },
  });
}

function evaluateCompliance(params: {
  channel: "EMAIL" | "WHATSAPP" | "SMS";
  contentType: "TEXT" | "TEMPLATE";
  whatsappMode: "BAILEYS" | "META";
  serviceWindowExpiresAt: Date | null;
  templateStatus: string | null;
}): { status: MessageStatus; errorCode?: string; errorMessage?: string } {
  if (params.channel !== "WHATSAPP") return { status: "QUEUED" };

  if (params.contentType === "TEXT") {
    if (params.whatsappMode === "BAILEYS") return { status: "QUEUED" };

    const windowOpen =
      params.serviceWindowExpiresAt !== null && params.serviceWindowExpiresAt.getTime() > Date.now();
    if (!windowOpen) {
      return {
        status: "TEMPLATE_REQUIRED",
        errorCode: "whatsapp_template_required",
        errorMessage: "WhatsApp free-form messages require an open 24h service window.",
      };
    }
    return { status: "QUEUED" };
  }

  if (params.templateStatus !== "APPROVED") {
    return {
      status: "FAILED",
      errorCode: "template_not_approved",
      errorMessage: "WhatsApp templates must be approved before they can be sent.",
    };
  }

  return { status: "QUEUED" };
}

export { applyOrangeSmsDeliveryReceipt, processSmsQueue } from "@/lib/sms/queue";

function webhookEventForStatus(status: MessageStatus) {
  if (status === "TEMPLATE_REQUIRED") return "message.template_required";
  if (status === "FAILED") return "message.failed";
  if (status === "SUBMISSION_UNKNOWN") return "message.submission_unknown";
  if (status === "SENT") return "message.sent";
  if (status === "DELIVERED") return "message.delivered";
  return "message.queued";
}

async function syncLiveMessage(organizationId: string, message: ReturnType<typeof serializeMessage>) {
  try {
    await convexServer.mutation(api.communication.upsertMessage, {
      organizationId,
      messageId: message.id,
      channel: message.channel,
      status: message.status,
      updatedAt: Date.now(),
    });
  } catch {
    // Convex is a live mirror only; durable Prisma writes remain authoritative.
  }
}

export function whatsappServiceWindowExpiresAt(receivedAt = new Date()) {
  return new Date(receivedAt.getTime() + WHATSAPP_WINDOW_MS);
}
