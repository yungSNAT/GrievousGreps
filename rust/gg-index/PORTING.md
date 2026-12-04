# Deploy source matching

The Rust indexer has the path matcher used by Docker COPY and ADD. The next
deploy extraction stage can use it in place of `src/graph/deploy-glob.ts`.

The port matches on UTF-16 code units, so wildcard width and descendant
ordering agree with JavaScript even when paths contain a surrogate pair
or an unpaired surrogate. Backslashes match literally. Malformed or empty
classes return no pattern, and a matched directory includes its descendants.

The TypeScript indexer still runs deployment extraction. The Rust unit tests
cover these boundaries, and the differential check compares compiled pattern
results and ordered descendants against the original module.
