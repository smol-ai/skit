import { Effect } from "effect";
import { Registry } from "../registry/index.js";
import { authorRegistry } from "../registry/author-sync.js";
import { librarySyncApi } from "../library/sync/api.js";

/** Local credential reads only. Hashes never enter events, status rows or logs. */
export const daemonAdapters = (home: string) => ({
  author: authorRegistry(home),
  credentials: (origin?: string) => Registry.credentialFingerprint({ home, origin }),
  library: Effect.gen(function* () {
    const auth = yield* Registry.librarySyncAccount();
    const transport = yield* librarySyncApi(auth);
    return { origin: auth.origin, token: auth.token, transport };
  }),
});
