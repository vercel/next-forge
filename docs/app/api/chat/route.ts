import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  stepCountIs,
  streamText,
} from "ai";
import { createTools } from "./tools";
import type { MyUIMessage } from "./types";
import { createSystemPrompt } from "./utils";

export const maxDuration = 60;

const MAX_MESSAGES = 20;
const MAX_PAGE_TITLE_LENGTH = 200;
const MAX_PAGE_URL_LENGTH = 500;
const MAX_PAGE_CONTENT_LENGTH = 12_000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 20;

const rateLimitStore = new Map<string, { count: number; resetAt: number }>();

const getClientIp = (req: Request): string =>
  req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
  req.headers.get("x-real-ip")?.trim() ||
  "unknown";

const isRateLimited = (ip: string): boolean => {
  const now = Date.now();
  for (const [key, value] of rateLimitStore) {
    if (now >= value.resetAt) {
      rateLimitStore.delete(key);
    }
  }
  const entry = rateLimitStore.get(ip);

  if (!entry || now >= entry.resetAt) {
    rateLimitStore.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return false;
  }

  if (entry.count >= RATE_LIMIT_MAX_REQUESTS) {
    return true;
  }

  entry.count += 1;
  return false;
};

const isAllowedOrigin = (req: Request): boolean => {
  const origin = req.headers.get("origin");
  if (!origin) {
    return true;
  }

  const host = req.headers.get("host");
  if (!host) {
    return false;
  }

  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
};

interface RequestBody {
  currentRoute: string;
  messages: MyUIMessage[];
  pageContext?: {
    title: string;
    url: string;
    content: string;
  };
}

export async function POST(req: Request) {
  if (!isAllowedOrigin(req)) {
    return new Response(JSON.stringify({ error: "Forbidden origin" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (isRateLimited(getClientIp(req))) {
    return new Response(JSON.stringify({ error: "Too many requests" }), {
      status: 429,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const { messages, currentRoute, pageContext }: RequestBody =
      await req.json();

    if (!Array.isArray(messages) || messages.length === 0) {
      return new Response(JSON.stringify({ error: "Invalid messages" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Filter out UI-only page context messages (they're just visual feedback)
    const actualMessages = messages
      .filter((msg) => !msg.metadata?.isPageContext)
      .slice(-MAX_MESSAGES);

    // If pageContext is provided, prepend it to the last user message
    let processedMessages = actualMessages;

    if (pageContext && actualMessages.length > 0) {
      const lastMessage = actualMessages.at(-1);

      if (!lastMessage) {
        return new Response(
          JSON.stringify({
            error: "No last message found",
          }),
          { status: 500 }
        );
      }

      if (lastMessage.role === "user") {
        // Extract text content from the message parts
        const userQuestion = lastMessage.parts
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");

        const safeTitle = String(pageContext.title ?? "").slice(
          0,
          MAX_PAGE_TITLE_LENGTH
        );
        const safeUrl = String(pageContext.url ?? "").slice(
          0,
          MAX_PAGE_URL_LENGTH
        );
        const safeContent = String(pageContext.content ?? "").slice(
          0,
          MAX_PAGE_CONTENT_LENGTH
        );

        processedMessages = [
          ...actualMessages.slice(0, -1),
          {
            ...lastMessage,
            parts: [
              {
                type: "text",
                text: `Here's the content from the current page:

**Page:** ${safeTitle}
**URL:** ${safeUrl}

---

${safeContent}

---

User question: ${userQuestion}`,
              },
            ],
          },
        ];
      }
    }

    const stream = createUIMessageStream({
      originalMessages: messages,
      execute: ({ writer }) => {
        const result = streamText({
          model: "openai/gpt-4.1-mini",
          messages: convertToModelMessages(processedMessages),
          stopWhen: stepCountIs(5),
          tools: createTools(writer),
          system: createSystemPrompt(currentRoute),
          prepareStep: ({ stepNumber }) => {
            if (stepNumber === 0) {
              return { toolChoice: { type: "tool", toolName: "search_docs" } };
            }
          },
        });

        writer.merge(result.toUIMessageStream());
      },
    });

    return createUIMessageStreamResponse({ stream });
  } catch (error) {
    console.error("AI chat API error:", error);

    return new Response(
      JSON.stringify({
        error: "Failed to process chat request. Please try again.",
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }
    );
  }
}
