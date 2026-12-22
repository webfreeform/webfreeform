import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { ComingSoon, SectionCard } from "../../components/app/Status";
import { ErrorCard, LoadingCard } from "../../components/app/States";
import { SwapLabel } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { SoonList } from "../../components/ui/card";
import { Input } from "../../components/ui/input";
import { Field } from "../../components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui/select";
import { api, errorMessage, type Preferences } from "../../lib/api";
import { qk, useMe } from "../../lib/queries";
import { fmtDate } from "../../lib/utils";

export default function Profile() {
  const me = useMe();
  const qc = useQueryClient();
  const [typed, setName] = useState<string | null>(null);
  const name = typed ?? me.data?.user.name ?? "";
  const save = useMutation({
    mutationFn: () => api.account.update(name.trim() || null),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: qk.me });
      toast.success("Name saved");
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  if (me.isLoading) return <LoadingCard />;
  if (me.isError || !me.data) return <ErrorCard error={me.error} retry={() => me.refetch()} />;
  const { user } = me.data;

  return (
    <>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <SectionCard
          title="Full name"
          description={`Shown in the dashboard. Member since ${fmtDate(user.createdAt, false)}.`}
          footer={
            <Button type="submit" variant="secondary" disabled={save.isPending || name.trim() === (user.name ?? "")}>
              <SwapLabel labels={["Save", "Saving…"]} active={save.isPending ? 1 : 0} />
            </Button>
          }
        >
          <Field id="acc-name" label="Name">
            <Input id="acc-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoComplete="name" autoCapitalize="words" enterKeyHint="done" />
          </Field>
        </SectionCard>
      </form>

      <SectionCard title="Account email" description="You sign in with this address and it receives account messages.">
        <Field id="acc-email" label="Email">
          <Input id="acc-email" type="email" value={user.email} readOnly className="text-fog" />
        </Field>
      </SectionCard>

      <TimeZone />

      <SectionCard title="More profile settings" badge={<ComingSoon />}>
        <SoonList
          label="Profile settings coming soon"
          items={[
            { name: "Avatar", text: "Upload a JPG, PNG or WebP image, up to 10 MB." },
            { name: "Change email", text: "Move the account to a different sign-in address." },
          ]}
        />
      </SectionCard>
    </>
  );
}

const BROWSER = "browser";
const browserZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
};
const allZones = () => {
  try {
    const list = Intl.supportedValuesOf("timeZone");
    return list.includes("UTC") ? list : ["UTC", ...list];
  } catch {
    return ["UTC"];
  }
};

/** Time zone for dates in the dashboard (App.tsx applies it) and for the monthly report. */
function TimeZone() {
  const qc = useQueryClient();
  const prefs = useQuery({ queryKey: qk.preferences, queryFn: api.preferences.get, staleTime: 60_000 });
  const saved = prefs.data?.preferences.timezone ?? null;
  const [picked, setValue] = useState<string | null>(null);
  const value = picked ?? saved ?? BROWSER;
  const save = useMutation({
    mutationFn: () => api.preferences.update({ timezone: value === BROWSER ? null : value }),
    onSuccess: (data) => {
      qc.setQueryData<{ preferences: Preferences }>(qk.preferences, (old) => ({ ...old, preferences: data.preferences }));
      toast.success("Time zone saved");
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const zones = allZones();
  const here = browserZone();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <SectionCard
        title="Time zone"
        description="Dates in the dashboard and in your monthly report use this zone."
        footer={
          <Button type="submit" variant="secondary" disabled={save.isPending || prefs.isLoading || value === (saved ?? BROWSER)}>
            <SwapLabel labels={["Save", "Saving…"]} active={save.isPending ? 1 : 0} />
          </Button>
        }
      >
        <Field id="acc-tz" label="Time zone" hint={value === BROWSER ? "Your monthly report uses UTC until you pick a zone." : undefined}>
          <Select value={value} onValueChange={setValue} disabled={prefs.isLoading}>
            <SelectTrigger id="acc-tz" aria-describedby={value === BROWSER ? "acc-tz-hint" : undefined}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={BROWSER}>This browser&apos;s zone ({here.replace(/_/g, " ")})</SelectItem>
              {zones.map((z) => (
                <SelectItem key={z} value={z}>
                  {z.replace(/_/g, " ")}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </SectionCard>
    </form>
  );
}
