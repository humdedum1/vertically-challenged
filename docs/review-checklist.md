Reviewers read this checklist per `REVIEW-RULES.md`.

1. Restored or copied pin layouts cannot attach to the wrong window when a restore is late or windows look alike. (humdedum1/vertically-challenged#119, humdedum1/vertically-challenged#129)
2. Close evidence keeps updating after the first stamp, and its shape is validated. (humdedum1/vertically-challenged#137, humdedum1/vertically-challenged#139)
3. Bulk close actions protect the clicked or selected tab and act only on the chosen set. (humdedum1/vertically-challenged#186)
4. A failed tab flush or query does not drop group title or colour changes, or fall back to an empty list that overwrites state. (humdedum1/vertically-challenged#159, humdedum1/vertically-challenged#185)
5. Partial browser reads are not treated as complete pinned-tab snapshots. (humdedum1/vertically-challenged#57)
6. Markdown export escapes titles, names and fallback URLs, and handles blank titles. (humdedum1/vertically-challenged#122, humdedum1/vertically-challenged#156)
7. The real wiring in `src/background/index.ts` is tested, not only the module behind it. (humdedum1/vertically-challenged#145)
8. Firefox behaviour is tested or tried live when the change differs there. (humdedum1/vertically-challenged#125)
