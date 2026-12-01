import { sql } from "drizzle-orm";
import { documents, folders } from "@/server/db/schema";
import type { ListPrivacy } from "@/lib/list-privacy";

// Correlated to the current document so every listing uses its current folder, including moves.
export const effectiveListPrivacySql = sql<ListPrivacy>`case
  when ${documents.listPrivacy} = 'title' or
    (select ${folders.listPrivacy} from ${folders} where ${folders.id} = ${documents.folderId}) = 'title' then 'title'
  when ${documents.listPrivacy} = 'preview' or
    (select ${folders.listPrivacy} from ${folders} where ${folders.id} = ${documents.folderId}) = 'preview' then 'preview'
  else 'visible' end`;

export const listTitleSql = sql<string>`case when (${effectiveListPrivacySql}) = 'title' then 'Hidden document' else ${documents.title} end`;
