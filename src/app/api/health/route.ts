import { NextResponse } from "next/server";
import { databaseAnswers } from "@/platform/db/ping";

export async function GET() {
  const ok = await databaseAnswers();
  return NextResponse.json({ ok }, { status: ok ? 200 : 503 });
}
