import { useMutation } from "@tanstack/react-query";
import { Mail, X } from "lucide-react";
import { useEffect, useState } from "react";
import { completeSignupOptIn, newsletterState, setNewsletterState, subscribe } from "../../lib/newsletter";
import { Button } from "../ui/button";

/**
 * One-time card at the foot of the Dashboard: "Want an email when we launch new free tools?" One click subscribes
 * the account email (placement "account"); "No thanks" or the X hides it for good on this browser. Nothing is
 * sent unless the user clicks, and MailCheap asks them to confirm by email first.
 */
export function NewsletterCard({ userId, email }: { userId: string; email: string }) {
  const [open, setOpen] = useState(false);
  const join = useMutation({
    mutationFn: () => subscribe(email, "account"),
    onSuccess: (r) => r.ok && setNewsletterState(userId, "subscribed"),
  });
  const done = join.data?.ok;

  useEffect(() => {
    let live = true;
    void completeSignupOptIn(userId, email).finally(() => {
      if (live) setOpen(!newsletterState(userId));
    });
    return () => {
      live = false;
    };
  }, [userId, email]);

  if (!open) return null;

  const dismiss = () => {
    setNewsletterState(userId, "dismissed");
    setOpen(false);
  };

  return (
    <section aria-labelledby="newsletter-card" className="relative mt-10 flex gap-3 rounded-[10px] border border-white/[0.06] bg-white/[0.02] p-4 pr-11">
      <Mail className="mt-0.5 size-4 shrink-0 text-soft-lime" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <h2 id="newsletter-card" className="text-sm/5 font-[590] text-paper">
          Want an email when we launch new free tools?
        </h2>
        <p className="mt-0.5 text-[13px]/5 text-fog">One short email a month, sent to {email}. Unsubscribe with one click.</p>
        {done ? (
          <p role="status" className="mt-3 text-[13px]/5 text-soft-lime">
            {join.data?.message}
          </p>
        ) : (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button size="xs" onClick={() => join.mutate()} disabled={join.isPending}>
              {join.isPending ? "Subscribing…" : "Yes, email me"}
            </Button>
            <Button size="xs" variant="ghost" onClick={dismiss} disabled={join.isPending}>
              No thanks
            </Button>
            <p role="status" className="text-[13px]/5 text-soft-red">
              {join.data?.message}
            </p>
          </div>
        )}
      </div>
      {!done && (
        <button
          type="button"
          onClick={dismiss}
          aria-label="Hide this"
          className="absolute top-2.5 right-2.5 flex size-7 items-center justify-center rounded-[6px] text-fog hover:bg-white/[0.05] hover:text-paper focus-visible:outline-2 focus-visible:outline-soft-lime"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      )}
    </section>
  );
}
