"use client";

import { useState } from "react";
import { MenuCheckboxItem, MenuLabel, MenuSeparator } from "@/components/ui/menu";
import { api, apiErrorText } from "@/lib/api";
import type { ListPrivacy } from "@/lib/list-privacy";

/** Resource settings affect list display only, never link sharing or access. */
export function ListPrivacyMenu({ id, value, folder = false, onChange }: {
  id: string;
  value: ListPrivacy;
  folder?: boolean;
  onChange?: (value: ListPrivacy) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save(next: ListPrivacy) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (folder) await api.folders.updateListPrivacy(id, next);
      else await api.documents.patch(id, { listPrivacy: next });
      if (onChange) onChange(next);
      else window.location.reload();
    } catch (error) {
      setError(apiErrorText(error, "Could not change list appearance."));
    } finally {
      setBusy(false);
    }
  }
  return <>
    <MenuSeparator />
    <MenuLabel>{folder ? "All documents · now and later" : "In document lists"}</MenuLabel>
    <MenuCheckboxItem aria-label="Hide preview" checked={value !== "visible"} disabled={busy}
      onSelect={(event) => { event.preventDefault(); void save(value === "visible" ? "preview" : "visible"); }}>
      Hide preview
    </MenuCheckboxItem>
    <MenuCheckboxItem aria-label="Hide title too" checked={value === "title"} disabled={busy}
      onSelect={(event) => { event.preventDefault(); void save(value === "title" ? "preview" : "title"); }}>
      Hide title too
    </MenuCheckboxItem>
    {error && <p role="alert" className="max-w-60 px-3 py-2 text-xs text-danger">{error}</p>}
    <MenuSeparator />
  </>;
}
