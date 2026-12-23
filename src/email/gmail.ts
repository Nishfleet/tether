import { gmail, type gmail_v1 } from "@googleapis/gmail";
import { OAuth2Client } from "google-auth-library";
import type { GoogleConfig } from "../calendar/config.ts";
import type { GoogleEndpoints } from "../calendar/google.ts";
import type { EmailBackend, EmailMessage, EmailSummary, EmailWatch, NewEmail } from "./types.ts";

export const GMAIL_SCOPES = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"] as const;

const MAX_RESULTS = 10;
const MAX_HISTORY_PAGES = 10;
const MAX_HISTORY_RESULTS = 500;
const SEARCH_HEADERS = ["From", "Subject"];
const SKIP_LABELS = new Set(["SENT", "DRAFT", "TRASH", "SPAM"]);

function header(item: gmail_v1.Schema$Message, name: string): string {
  const found = item.payload?.headers?.find((entry) => entry.name?.toLowerCase() === name.toLowerCase());
  return found?.value ?? "";
}

const decode = (data: string | null | undefined) => (data ? Buffer.from(data, "base64url").toString("utf8") : "");

function plainText(part: gmail_v1.Schema$MessagePart | undefined): string {
  if (!part) return "";
  if (part.mimeType === "text/plain") return decode(part.body?.data);
  for (const child of part.parts ?? []) {
    const found = plainText(child);
    if (found) return found;
  }
  return "";
}

const named = (item: gmail_v1.Schema$Message) => ({
  from: header(item, "From"),
  to: header(item, "To"),
  subject: header(item, "Subject"),
});

const sentAt = (item: gmail_v1.Schema$Message): Date | undefined => {
  const ms = Number(item.internalDate);
  return Number.isFinite(ms) && item.internalDate !== undefined ? new Date(ms) : undefined;
};

const mimeSubject = (subject: string): string => {
  if (/^[\x20-\x7E]*$/.test(subject)) return subject;
  const words: string[] = [];
  let chunk = "";
  let used = 0;
  for (const char of subject) {
    const size = Buffer.byteLength(char, "utf8");
    if (used + size > 45 && chunk) {
      words.push(`=?UTF-8?B?${Buffer.from(chunk, "utf8").toString("base64")}?=`);
      chunk = "";
      used = 0;
    }
    chunk += char;
    used += size;
  }
  if (chunk) words.push(`=?UTF-8?B?${Buffer.from(chunk, "utf8").toString("base64")}?=`);
  return words.join("\r\n ");
};

const raw = (email: NewEmail) =>
  Buffer.from(`To: ${email.to}\r\nSubject: ${mimeSubject(email.subject)}\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\n${email.body}`, "utf8").toString(
    "base64url",
  );

export function gmailBackend(config: GoogleConfig, endpoints: GoogleEndpoints = {}): EmailBackend {
  const auth = new OAuth2Client({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    ...(endpoints.tokenUrl ? { endpoints: { oauth2TokenUrl: endpoints.tokenUrl } } : {}),
  });
  auth.setCredentials({ refresh_token: config.refreshToken });
  const client = gmail({ version: "v1", auth, ...(endpoints.gmailRoot ? { rootUrl: endpoints.gmailRoot } : {}) });

  const search = async (query: string): Promise<EmailSummary[]> => {
    const listed = await client.users.messages.list({ userId: "me", q: query, maxResults: MAX_RESULTS });
    const found: EmailSummary[] = [];
    for (const entry of listed.data.messages ?? []) {
      if (!entry.id) continue;
      const item = (await client.users.messages.get({ userId: "me", id: entry.id, format: "metadata", metadataHeaders: SEARCH_HEADERS })).data;
      found.push({ id: entry.id, ...named(item), date: sentAt(item), snippet: item.snippet ?? "" });
    }
    return found;
  };

  const read = async (id: string): Promise<EmailMessage> => {
    const item = (await client.users.messages.get({ userId: "me", id, format: "full" })).data;
    const body = plainText(item.payload) || item.snippet || "";
    return { id, ...named(item), date: sentAt(item), body };
  };

  const summary = async (id: string): Promise<EmailSummary> => {
    const item = (await client.users.messages.get({ userId: "me", id, format: "metadata", metadataHeaders: SEARCH_HEADERS })).data;
    return { id, ...named(item), date: sentAt(item), snippet: item.snippet ?? "" };
  };

  const watch = async (cursor: string | null): Promise<EmailWatch> => {
    const profile = (await client.users.getProfile({ userId: "me" })).data;
    const current = profile.historyId === undefined || profile.historyId === null ? "" : String(profile.historyId);
    if (!current) throw new Error("Gmail profile has no historyId");
    if (cursor === null) return { nextCursor: current, items: [] };
    const ids = new Set<string>();
    let latest = cursor;
    let sawLatest = false;
    let pageToken: string | undefined;
    try {
      for (let pages = 0; pages < MAX_HISTORY_PAGES; pages += 1) {
        const page = await client.users.history.list({
          userId: "me",
          startHistoryId: cursor,
          historyTypes: ["messageAdded"],
          maxResults: MAX_HISTORY_RESULTS,
          ...(pageToken ? { pageToken } : {}),
        });
        for (const entry of page.data.history ?? []) {
          const added = entry.messagesAdded ?? [];
          if (added.length > 0) {
            for (const item of added) {
              const message = item.message;
              if (!message?.id) continue;
              const labels = new Set(message.labelIds ?? []);
              if ([...SKIP_LABELS].some((label) => labels.has(label))) continue;
              ids.add(message.id);
            }
          } else {
            for (const message of entry.messages ?? []) {
              if (!message?.id) continue;
              const labels = new Set(message.labelIds ?? []);
              if ([...SKIP_LABELS].some((label) => labels.has(label))) continue;
              ids.add(message.id);
            }
          }
        }
        if (page.data.historyId) {
          latest = page.data.historyId;
          sawLatest = true;
        }
        pageToken = page.data.nextPageToken ?? undefined;
        if (!pageToken) break;
      }
    } catch (error) {
      const detail = error as { code?: unknown; status?: unknown; response?: { status?: unknown } };
      const status = Number(detail.code) || Number(detail.status) || Number(detail.response?.status);
      const message = error instanceof Error ? error.message : "";
      if (status === 404 || status === 410 || /historyId|not found|\b(404|410)\b/i.test(message)) return { nextCursor: current, items: [] };
      throw error;
    }
    if (!sawLatest) latest = current;
    const found = [...ids].slice(0, 100);
    const items = await Promise.all(found.map(summary));
    if (found.length < ids.size) latest = current;
    return { nextCursor: latest, items };
  };

  return {
    source: "google",
    search,
    read,
    watch,
    draft: async (email) => {
      await client.users.drafts.create({ userId: "me", requestBody: { message: { raw: raw(email) } } });
    },
    send: async (email) => {
      await client.users.messages.send({ userId: "me", requestBody: { raw: raw(email) } });
    },
  };
}
