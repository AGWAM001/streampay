import { NextResponse } from "next/server";
import {
  authenticateNotificationRequest,
  checkRateLimit,
  defaultSubscriptionStore,
} from "@/lib/notifications";

const APPEND_ONLY_ERROR = {
  error: "Audit history is append-only and cannot be modified or deleted.",
};

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const address = searchParams.get("address");

  if (!address) {
    return NextResponse.json({ error: "Missing address query parameter" }, { status: 400 });
  }

  if (!checkRateLimit(`hist:${address}`, 60, 900)) {
    return NextResponse.json(
      { error: "Too many history requests. Please try again later." },
      { status: 429 }
    );
  }

  const auth = authenticateNotificationRequest(req, address);
  if (!auth.valid) {
    return NextResponse.json(
      { error: `Address verification failed: ${auth.reason}` },
      { status: 401 }
    );
  }

  const pageParam = Number(searchParams.get("page") ?? "1");
  const pageSizeParam = Number(searchParams.get("pageSize") ?? "20");

  const history = await defaultSubscriptionStore.getAuditHistory(address, {
    page: Number.isFinite(pageParam) ? pageParam : 1,
    pageSize: Number.isFinite(pageSizeParam) ? pageSizeParam : 20,
  });

  return NextResponse.json(history);
}

export async function POST() {
  return NextResponse.json(APPEND_ONLY_ERROR, { status: 405 });
}

export async function PUT() {
  return NextResponse.json(APPEND_ONLY_ERROR, { status: 405 });
}

export async function PATCH() {
  return NextResponse.json(APPEND_ONLY_ERROR, { status: 405 });
}

export async function DELETE() {
  return NextResponse.json(APPEND_ONLY_ERROR, { status: 405 });
}
