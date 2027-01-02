import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/auth";
import { runBroadcast } from "@/lib/broadcast-runner";
import { logActivity } from "@/lib/audit";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: { id: string } }) {
  try {
    await requireUser();
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: e.status || 401 });
  }
  const id = Number(params.id);
  if (!id) return NextResponse.json({ error: "invalid id" }, { status: 400 });
  const broadcast = db().prepare("SELECT * FROM broadcasts WHERE id = ?").get(id);
  if (!broadcast) return NextResponse.json({ error: "not found" }, { status: 404 });
  const recipients = db()
    .prepare(
      `SELECT br.id, br.status, br.wa_message_id, br.error, br.sent_at, c.wa_id, c.name
         FROM broadcast_recipients br
         JOIN contacts c ON c.id = br.contact_id
        WHERE br.broadcast_id = ?
        ORDER BY br.id ASC`,
    )
    .all(id);
  return NextResponse.json({ broadcast, recipients });
}

/** POST — resume a paused broadcast. Flips status back to pending and
 *  re-triggers the runner for recipients that are still pending. */
export async function POST(req: Request, { params }: { params: { id: string } }) {
  let user;
  try {
    user = await requireUser();
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: e.status || 401 });
  }
  const id = Number(params.id);
  if (!id) return NextResponse.json({ error: "invalid id" }, { status: 400 });
  const body = await req.json().catch(() => ({}));
  const action = String(body?.action || "");
  if (action !== "resume" && action !== "pause" && action !== "tag_failed") {
    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  }
  const broadcast = db().prepare("SELECT id, name, status FROM broadcasts WHERE id = ?").get(id) as
    | { id: number; name: string; status: string }
    | undefined;
  if (!broadcast) return NextResponse.json({ error: "not found" }, { status: 404 });

  if (action === "tag_failed") {
    // Tag each failed recipient's contact based on the failure reason, so
    // the user can target / exclude them in future broadcasts. Rules:
    //   "Spam Rate limit"       → retry-ratelimit  (retry when tier resets)
    //   "healthy ecosystem"     → retry-eco        (retry later w/ utility)
    //   "Message undeliverable" → dead-number      (exclude from future)
    //   "experiment"            → (no tag — Meta-side, no action helps)
    const rules: Array<{ like: string; tag: string }> = [
      { like: "%Spam Rate limit%", tag: "retry-ratelimit" },
      { like: "%healthy ecosystem%", tag: "retry-eco" },
      { like: "%Message undeliverable%", tag: "dead-number" },
    ];
    const results: Record<string, number> = {};
    for (const r of rules) {
      const stmt = db().prepare(
        `UPDATE contacts
            SET tags = json_insert(COALESCE(tags,'[]'), '$[#]', ?)
          WHERE id IN (
            SELECT DISTINCT br.contact_id FROM broadcast_recipients br
             WHERE br.broadcast_id = ? AND br.status='failed' AND br.error LIKE ?
          )
            AND (tags IS NULL OR tags NOT LIKE ?)`,
      );
      const info = stmt.run(r.tag, id, r.like, `%"${r.tag}"%`);
      results[r.tag] = Number(info.changes) || 0;
    }
    const total = Object.values(results).reduce((a, b) => a + b, 0);
    logActivity({
      user: { id: user.id, name: user.name, role: user.role },
      action: "broadcast.tag_failed",
      entityType: "broadcast",
      entityId: id,
      summary: `Tagged ${total} failed recipients on "${broadcast.name}" (${Object.entries(
        results,
      )
        .map(([t, n]) => `${t}:${n}`)
        .join(", ")})`,
    });
    return NextResponse.json({ ok: true, tagged: results, total });
  }

  if (action === "pause") {
    // Manual pause. We flip the status to 'paused'; the in-flight runner's
    // mid-loop status check (every few recipients) picks this up and stops
    // cleanly, leaving the remaining recipients as 'pending' for Resume.
    if (broadcast.status !== "running" && broadcast.status !== "pending") {
      return NextResponse.json(
        {
          error: `can only pause a running or pending broadcast (status=${broadcast.status})`,
        },
        { status: 409 },
      );
    }
    db().prepare("UPDATE broadcasts SET status = 'paused' WHERE id = ?").run(id);
    logActivity({
      user: { id: user.id, name: user.name, role: user.role },
      action: "broadcast.pause",
      entityType: "broadcast",
      entityId: id,
      summary: `Broadcast "${broadcast.name}" paused by ${user.name}`,
    });
    return NextResponse.json({ ok: true });
  }

  // action === "resume"
  // "paused" = safeguard or user paused; "running" = the previous runner
  // died (systemd restart, crash) but the row still reads running. In both
  // cases we re-queue as pending and re-trigger the runner, which is safe
  // because runBroadcast only picks up recipients whose status is pending.
  if (broadcast.status !== "paused" && broadcast.status !== "running") {
    return NextResponse.json(
      {
        error: `can only resume a paused or stalled broadcast (status=${broadcast.status})`,
      },
      { status: 409 },
    );
  }
  db().prepare("UPDATE broadcasts SET status = 'pending' WHERE id = ?").run(id);
  logActivity({
    user: { id: user.id, name: user.name, role: user.role },
    action: "broadcast.resume",
    entityType: "broadcast",
    entityId: id,
    summary: `Broadcast "${broadcast.name}" resumed by ${user.name} (was ${broadcast.status})`,
  });
  runBroadcast(id).catch((e) => console.error("broadcast resume error", e));
  return NextResponse.json({ ok: true });
}
