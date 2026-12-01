// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { Menu, MenuContent, MenuTrigger } from "@/components/ui/menu";
import { api } from "@/lib/api";
import type { DocumentDto, FolderDto } from "@/server/dto";
import type { ListPrivacy } from "@/lib/list-privacy";
import { ListPrivacyMenu } from "./list-privacy-menu";

const document: DocumentDto = {
  id: "resource", title: "Personal", storage: "local", ownerId: "owner",
  linkAccess: "private", linkPreview: false, listPrivacy: "visible",
  gistId: null, gistFile: null, repoOwner: null, repoName: null, repoBranch: null, repoPath: null,
  publishedAt: null, hasUnpublishedChanges: false, githubUrl: null,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};
const folder: FolderDto = {
  id: "resource", name: "Personal", ownerId: "owner", ownerName: null, ownerLogin: null,
  role: "owner", linkAccess: "private", listPrivacy: "visible", documentCount: 0,
  createdAt: document.createdAt, updatedAt: document.updatedAt,
};

function Harness({ folder = false }: { folder?: boolean }) {
  const [value, setValue] = useState<ListPrivacy>("visible");
  return <Menu defaultOpen>
    <MenuTrigger>Actions</MenuTrigger>
    <MenuContent><ListPrivacyMenu id="resource" value={value} folder={folder} onChange={setValue} /></MenuContent>
  </Menu>;
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("hides preview when hiding a title and clears both when preview is shown again", async () => {
  const patch = vi.spyOn(api.documents, "patch").mockResolvedValue({ document });
  const user = userEvent.setup();
  render(<Harness />);
  const title = screen.getByRole("menuitemcheckbox", { name: "Hide title too" });
  await user.click(title);
  await waitFor(() => expect(title).toBeChecked());
  expect(screen.getByRole("menuitemcheckbox", { name: "Hide preview" })).toBeChecked();
  expect(patch).toHaveBeenLastCalledWith("resource", { listPrivacy: "title" });
  await user.click(screen.getByRole("menuitemcheckbox", { name: "Hide preview" }));
  await waitFor(() => expect(title).not.toBeChecked());
  expect(patch).toHaveBeenLastCalledWith("resource", { listPrivacy: "visible" });
});

it("keeps the previous setting and lets the user retry a failed write", async () => {
  const patch = vi.spyOn(api.documents, "patch").mockRejectedValueOnce(new Error("Please try again"))
    .mockResolvedValue({ document });
  const user = userEvent.setup();
  render(<Harness />);
  const preview = screen.getByRole("menuitemcheckbox", { name: "Hide preview" });
  await user.click(preview);
  expect(await screen.findByRole("alert")).toHaveTextContent("Please try again");
  expect(preview).not.toBeChecked();
  await user.click(preview);
  await waitFor(() => expect(preview).toBeChecked());
  expect(patch).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("saves the folder policy rather than changing document sharing", async () => {
  const patch = vi.spyOn(api.folders, "updateListPrivacy").mockResolvedValue({ folder });
  const documentPatch = vi.spyOn(api.documents, "patch");
  const user = userEvent.setup();
  render(<Harness folder />);
  await user.click(screen.getByRole("menuitemcheckbox", { name: "Hide preview" }));
  await waitFor(() => expect(screen.getByRole("menuitemcheckbox", { name: "Hide preview" })).toBeChecked());
  expect(patch).toHaveBeenCalledWith("resource", "preview");
  expect(documentPatch).not.toHaveBeenCalled();
});
