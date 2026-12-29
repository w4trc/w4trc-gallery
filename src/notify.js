// Tells officers on Discord that photos are waiting for review.

/** Sends the notice for a submission and records that it went out. Never throws. */
export async function notifyOfficers(env, id) {
  if (!env.DISCORD_WEBHOOK_URL) return;
  try {
    const sub = await env.DB.prepare(
      "SELECT *, (SELECT COUNT(*) FROM uploads WHERE submission_id = submissions.id) AS n FROM submissions WHERE id = ?"
    )
      .bind(id)
      .first();
    const embed = {
      title: `Gallery photos #${id}: ${sub.n} photo${sub.n === 1 ? "" : "s"} to review`,
      url: `${env.GALLERY_URL}/admin`,
      color: 0xf59e0b,
      fields: [
        { name: "From", value: sub.callsign ? `${sub.name} (${sub.callsign})` : sub.name, inline: true },
        { name: "Event", value: sub.event + (sub.event_date ? ` (${sub.event_date})` : ""), inline: true },
        ...(sub.notes ? [{ name: "Notes", value: sub.notes.slice(0, 1024) }] : []),
      ],
    };
    const res = await fetch(env.DISCORD_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "W4TRC Gallery", embeds: [embed] }),
    });
    if (!res.ok) throw new Error(`Discord returned HTTP ${res.status}`);
    await env.DB.prepare("UPDATE submissions SET notified = 1 WHERE id = ?").bind(id).run();
  } catch (err) {
    // Left at notified = 0, so the daily run tries again.
    console.error(`Discord notice for submission ${id} failed:`, err.message);
  }
}
