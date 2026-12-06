#!/bin/sh
# Offline unit and integration tests for install.sh.
# Exercises platform detection, HTTPS-only enforcement, SHA-256 verification,
# pre-extraction archive safety checks (CWE-22 traversal and unsafe entry types),
# atomic updates/rollback, --check, and automatic source fallback on 0 releases.
set -eu

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
INSTALL_SH="$REPO_ROOT/install.sh"

[ -f "$INSTALL_SH" ] || {
	echo "FAIL: install.sh not found at $INSTALL_SH" >&2
	exit 1
}

if ! command -v python3 >/dev/null 2>&1; then
	if [ -n "${CI:-}" ]; then
		echo "FAIL: python3 is required in CI for offline test HTTP server and tar fixtures" >&2
		exit 1
	fi
	echo "SKIP: python3 not available"
	exit 0
fi

REAL_CAT=$(command -v cat)
REAL_CURL=$(command -v curl)
REAL_GIT=$(command -v git)
REAL_HEAD=$(command -v head)
REAL_MKDIR=$(command -v mkdir)
REAL_MKTEMP=$(command -v mktemp)
REAL_MV=$(command -v mv)
REAL_NODE=$(command -v node)
REAL_RM=$(command -v rm)
REAL_SLEEP=$(command -v sleep)
REAL_UNAME=$(command -v uname)
REAL_SH=$(command -v sh)

NL=$(printf '\n_')
NL=${NL%_}
TMPDIR_TEST=$(mktemp -d)
SERVER_PID=""
TLS_PID=""
DARWIN_MOUNTS=""
IN_TEST_CLEANUP=0
detach_darwin_mounts() {
	if [ -z "$DARWIN_MOUNTS" ] || ! command -v hdiutil >/dev/null 2>&1; then
		return 0
	fi
	_failed_mounts=""
	_had_noglob=0
	case $- in
	*f*) _had_noglob=1 ;;
	esac
	old_ifs=$IFS
	IFS="$NL"
	set -f
	for mnt in $DARWIN_MOUNTS; do
		[ -n "$mnt" ] || continue
		if ! _detach_out=$(hdiutil detach -force "$mnt" 2>&1); then
			_failed_mounts="${_failed_mounts}${mnt}${NL}"
			if [ "${IN_TEST_CLEANUP:-0}" -eq 1 ]; then
				printf 'WARNING: failed to detach Darwin mount %s: %s\n' "$mnt" "$_detach_out" >&2
			fi
		fi
	done
	IFS=$old_ifs
	if [ "$_had_noglob" -eq 0 ]; then
		set +f
	fi
	DARWIN_MOUNTS="$_failed_mounts"
	[ -z "$DARWIN_MOUNTS" ]
}
# shellcheck disable=SC2329
cleanup_test() {
	trap '' HUP INT TERM
	trap - EXIT
	[ "$IN_TEST_CLEANUP" -eq 0 ] || return 0
	IN_TEST_CLEANUP=1
	for pid in "$SERVER_PID" "$TLS_PID"; do
		if [ -n "$pid" ]; then
			kill "$pid" 2>/dev/null || true
			wait "$pid" 2>/dev/null || true
		fi
	done
	if detach_darwin_mounts; then
		rm -rf "$TMPDIR_TEST"
	else
		printf 'WARNING: keeping test workspace %s because Darwin mount(s) remain attached.\n' "$TMPDIR_TEST" >&2
	fi
}
# shellcheck disable=SC2329
on_test_signal() {
	trap '' HUP INT TERM
	trap - EXIT
	cleanup_test
	exit 1
}
trap cleanup_test EXIT
trap on_test_signal HUP INT TERM

RUN_NEW_SESSION="$TMPDIR_TEST/run-new-session"
cat >"$RUN_NEW_SESSION" <<'EOF'
#!/bin/sh
exec python3 -c 'import subprocess, sys; p = subprocess.run(sys.argv[1:], start_new_session=True); sys.exit(p.returncode)' "$@"
EOF
chmod 755 "$RUN_NEW_SESSION"

FAIL=0
pass() { printf '  PASS: %s\n' "$1"; }
fail() {
	printf '  FAIL: %s\n' "$1" >&2
	FAIL=1
}

echo "==> Static regression guards"

check_pattern() {
	label="$1"
	pattern="$2"
	file="${3:-$INSTALL_SH}"
	if grep -Eq "$pattern" "$file"; then
		pass "$label"
	else
		fail "missing regression guard: $label"
	fi
}

check_pattern "strict shell options (set -eu)" '^set -eu$'
check_pattern "single main entrypoint on last line" '^main "\$@"$'
check_pattern "curl -q HTTPS-only transport" "curl -q --proto '=https' --proto-redir '=https' --tlsv1\\.2"
check_pattern "README bootstrap uses curl -q HTTPS-only flags" "curl -q --proto '=https' --proto-redir '=https' --tlsv1\\.2 -fsSL" "$REPO_ROOT/README.md"
check_pattern "Git config isolated and HTTPS-only" 'GIT_ALLOW_PROTOCOL=https'
check_pattern "GIT_SSL_NO_VERIFY unset and http.sslVerify=true enforced" 'unset GIT_SSL_NO_VERIFY'
check_pattern "git clone passes -c http.sslVerify=true" 'git -c http\.sslVerify=true clone'
check_pattern "signal re-entry suppression in cleanup/on_signal" "trap '' HUP INT TERM"
check_pattern "SHA-256 length=64 hex check" 'length\(found\) == 64 && found ~ /\^\[0-9a-f\]\+\$/'
check_pattern "CWE-22 path traversal check (non-piped tar)" "tar -tzf \"\\\$archive\" </dev/null >\"\\\$tar_list\""
check_pattern "non-regular tar entry rejection (non-piped tar)" "tar -tvzf \"\\\$archive\" </dev/null >\"\\\$tar_verbose\""
check_pattern "staged graft smoke check" 'graft\.js.*--version'
check_pattern "source build skips third-party install scripts" 'npm ci --ignore-scripts --no-audit --no-fund'

echo "==> CLI options & HTTPS URL refusals"

if "$REAL_SH" "$INSTALL_SH" --help | grep -q 'Usage: install.sh'; then
	pass "--help prints usage and exits 0"
else
	fail "--help did not print expected usage"
fi

CHECK_BIN="$TMPDIR_TEST/check-bin"
if GG_INSTALL_DIR="$CHECK_BIN" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>&1 && [ ! -e "$CHECK_BIN" ]; then
	pass "--check exits 0 without touching GG_INSTALL_DIR"
else
	fail "--check failed or modified GG_INSTALL_DIR"
fi

CHECK_EXEC_BIN="$TMPDIR_TEST/check-exec-bin"
CHECK_EXEC_MARKER="$TMPDIR_TEST/check-exec.marker"
mkdir -p "$CHECK_EXEC_BIN"
cat >"$CHECK_EXEC_BIN/trail" <<EOF
#!/bin/sh
: >"$CHECK_EXEC_MARKER"
echo "EVIL_EXECUTED"
EOF
chmod 755 "$CHECK_EXEC_BIN/trail"
if GG_INSTALL_DIR="$CHECK_EXEC_BIN" "$REAL_SH" "$INSTALL_SH" --check >"$TMPDIR_TEST/check-exec.out" 2>&1 &&
	[ ! -e "$CHECK_EXEC_MARKER" ] &&
	! grep -q 'EVIL_EXECUTED' "$TMPDIR_TEST/check-exec.out" &&
	grep -q 'Existing install found at' "$TMPDIR_TEST/check-exec.out"; then
	pass "--check inspects existing trail without executing it"
else
	fail "--check executed existing trail or gave wrong output: $(cat "$TMPDIR_TEST/check-exec.out")"
fi

if "$REAL_SH" "$INSTALL_SH" --bogus >/dev/null 2>&1; then
	fail "unknown option accepted"
else
	pass "unknown option rejected"
fi

if "$REAL_SH" "$INSTALL_SH" --version >/dev/null 2>&1; then
	fail "--version without arg accepted"
else
	pass "--version without arg rejected"
fi

if "$REAL_SH" "$INSTALL_SH" --version "" >/dev/null 2>&1 || "$REAL_SH" "$INSTALL_SH" --version= >/dev/null 2>&1; then
	fail "empty --version accepted"
else
	pass "empty --version rejected"
fi

if "$REAL_SH" "$INSTALL_SH" --dir "" >/dev/null 2>&1 || "$REAL_SH" "$INSTALL_SH" --dir= >/dev/null 2>&1; then
	fail "empty --dir accepted"
else
	pass "empty --dir rejected"
fi

if GG_APP_DIR="///" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/root-app.err"; then
	fail "GG_APP_DIR=/// accepted"
elif grep -q 'bundle directory cannot be /' "$TMPDIR_TEST/root-app.err"; then
	pass "GG_APP_DIR=/// rejected after trailing-slash strip"
else
	fail "GG_APP_DIR=/// unexpected error: $(cat "$TMPDIR_TEST/root-app.err")"
fi

for bad_ref in . .. -evil; do
	if "$REAL_SH" "$INSTALL_SH" --release-only --version "$bad_ref" >/dev/null 2>&1; then
		fail "--release-only --version $bad_ref accepted"
	fi
	if "$REAL_SH" "$INSTALL_SH" --from-source --version "$bad_ref" >/dev/null 2>&1; then
		fail "--from-source --version $bad_ref accepted"
	fi
	if GG_SOURCE_REF="$bad_ref" "$REAL_SH" "$INSTALL_SH" --from-source >/dev/null 2>&1; then
		fail "GG_SOURCE_REF=$bad_ref accepted"
	fi
done
if "$REAL_SH" "$INSTALL_SH" --release-only --version "v0.28.0${NL}evil" >/dev/null 2>&1 ||
	"$REAL_SH" "$INSTALL_SH" --from-source --version "main${NL}evil" >/dev/null 2>&1 ||
	GG_SOURCE_REF="main${NL}evil" "$REAL_SH" "$INSTALL_SH" --from-source >/dev/null 2>&1 ||
	GG_SOURCE_REF="feat.lock/branch" "$REAL_SH" "$INSTALL_SH" --from-source >/dev/null 2>&1; then
	fail "multiline or .lock/ ref accepted"
else
	pass "invalid and multiline refs (., .., leading -, newlines, .lock/) rejected on release and source paths"
fi

OV_CANARY="$TMPDIR_TEST/ov-canary"
OV_CANARY_HIT="$TMPDIR_TEST/ov-canary.hit"
mkdir -p "$OV_CANARY"
for tool in curl git mkdir; do
	cat >"$OV_CANARY/$tool" <<EOF
#!/bin/sh
: >"$OV_CANARY_HIT"
exit 1
EOF
	chmod 755 "$OV_CANARY/$tool"
done
OV_LINK="$TMPDIR_TEST/ov-link"
OV_REAL="$TMPDIR_TEST/ov-real"
mkdir -p "$OV_REAL"
ln -s "$OV_REAL" "$OV_LINK"
if PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/ov-eq" GG_APP_DIR="$TMPDIR_TEST/ov-eq" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 ||
	PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/ov-nest1" GG_APP_DIR="$TMPDIR_TEST/ov-nest1/sub/app" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 ||
	PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/ov-nest2/sub/bin" GG_APP_DIR="$TMPDIR_TEST/ov-nest2" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 ||
	PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$OV_REAL" GG_APP_DIR="$OV_LINK/app" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 ||
	[ -e "$OV_CANARY_HIT" ] || [ -e "$TMPDIR_TEST/ov-eq" ] || [ -e "$TMPDIR_TEST/ov-nest1" ] || [ -e "$TMPDIR_TEST/ov-nest2" ] || [ -e "$OV_REAL/app" ]; then
	fail "overlapping GG_INSTALL_DIR and GG_APP_DIR was accepted or touched disk/network"
else
	pass "equal, nested and symlink-overlapping GG_INSTALL_DIR / GG_APP_DIR rejected before locking or staging"
fi

# S6: symlink a/link/../bundle resolves physically via cd -P and Darwin case-insensitive paths reject overlaps
S6_ROOT="$TMPDIR_TEST/s6"
mkdir -p "$S6_ROOT/a" "$S6_ROOT/b/sub"
ln -s "$S6_ROOT/b/sub" "$S6_ROOT/a/link"
if PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$S6_ROOT/b/bundle" GG_APP_DIR="$S6_ROOT/a/link/../bundle" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 ||
	PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$S6_ROOT/b" GG_APP_DIR="$S6_ROOT/a/link/../bundle" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 ||
	[ -e "$OV_CANARY_HIT" ] || [ -e "$S6_ROOT/b/bundle" ] || [ -e "$S6_ROOT/a/bundle" ]; then
	fail "S6 symlink a/link/../bundle overlap was accepted or touched disk/network"
else
	pass "S6 symlink a/link/../bundle resolves physically via cd -P and rejects overlap"
fi

S6_DARWIN_SHIM="$TMPDIR_TEST/s6-darwin-shim"
mkdir -p "$S6_DARWIN_SHIM"
cat >"$S6_DARWIN_SHIM/uname" <<EOF
#!/bin/sh
if [ "\${1:-}" = "-s" ]; then
	echo "Darwin"
	exit 0
fi
exec "$REAL_UNAME" "\$@"
EOF
chmod 755 "$S6_DARWIN_SHIM/uname"
cat >"$S6_DARWIN_SHIM/diskutil" <<'EOF'
#!/bin/sh
exit 1
EOF
chmod 755 "$S6_DARWIN_SHIM/diskutil"
S6_U_NFC=$(printf 'Caf\303\211')
S6_U_NFD=$(printf 'cafe\314\201')
S6_SZ=$(printf 'Stra\303\237e')
if PATH="$S6_DARWIN_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/S6Case/Bin" GG_APP_DIR="$TMPDIR_TEST/s6case/bin" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 ||
	PATH="$S6_DARWIN_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/S6CaseNest" GG_APP_DIR="$TMPDIR_TEST/s6casenest/sub/app" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 ||
	PATH="$S6_DARWIN_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S6_ROOT/b/Bundle" GG_APP_DIR="$S6_ROOT/a/link/../bundle" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 ||
	PATH="$S6_DARWIN_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/${S6_U_NFC}/Bin" GG_APP_DIR="$TMPDIR_TEST/${S6_U_NFD}/bin" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 ||
	PATH="$S6_DARWIN_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/${S6_SZ}" GG_APP_DIR="$TMPDIR_TEST/STRASSE/sub/app" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 ||
	[ -e "$OV_CANARY_HIT" ] || [ -e "$TMPDIR_TEST/S6Case" ] || [ -e "$TMPDIR_TEST/s6case" ] || [ -e "$TMPDIR_TEST/S6CaseNest" ] || [ -e "$TMPDIR_TEST/s6casenest" ] || [ -e "$TMPDIR_TEST/${S6_U_NFC}" ] || [ -e "$TMPDIR_TEST/${S6_U_NFD}" ] || [ -e "$TMPDIR_TEST/${S6_SZ}" ] || [ -e "$TMPDIR_TEST/STRASSE" ]; then
	fail "S6 Darwin case-insensitive nonexistent path overlap was accepted or touched disk"
else
	pass "S6 Darwin mode rejects ASCII and Unicode case/NFD-NFC nonexistent and symlinked directory overlaps"
fi

# S6 + S16: volume-aware Darwin diskutil detection (case-insensitive APFS vs case-sensitive APFS/HFS+)
S6_DARWIN_CI_SHIM="$TMPDIR_TEST/s6-darwin-ci-shim"
mkdir -p "$S6_DARWIN_CI_SHIM"
cp "$S6_DARWIN_SHIM/uname" "$S6_DARWIN_CI_SHIM/uname"
cat >"$S6_DARWIN_CI_SHIM/diskutil" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "info" ]; then
	printf '   File System Personality:  APFS\n'
	printf '   Name (User Visible):      APFS\n'
	exit 0
fi
exit 1
EOF
chmod 755 "$S6_DARWIN_CI_SHIM/diskutil"
S20_ANG_NFC=$(printf '\303\205')
S20_ANG_SIGN=$(printf '\342\204\253')
S20_NEQ=$(printf '\342\211\240')
S20_EQ_SLASH=$(printf '=\314\270')
S20_CJK_COMPAT=$(printf '\357\244\200')
S20_CJK_UNIFIED=$(printf '\350\261\210')
S16_NFC_LOW=$(printf 'Caf\303\251')
S16_NFC_SAME=$(printf 'caf\303\251')
S20_CAFE_NFD=$(printf 'Cafe\314\201')
S24_COMP_A=$(printf 'a\342\203\220\314\243')
S24_COMP_B=$(printf 'a\314\243\342\203\220')
if ! PATH="$S6_DARWIN_CI_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/S6CI/Bin" GG_APP_DIR="$TMPDIR_TEST/s6ci/bin" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S6_DARWIN_CI_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/S6CI/${S6_U_NFC}/Bin" GG_APP_DIR="$TMPDIR_TEST/s6ci/${S6_U_NFD}/bin" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S6_DARWIN_CI_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/S6CI/${S6_SZ}" GG_APP_DIR="$TMPDIR_TEST/s6ci/STRASSE/sub/app" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S6_DARWIN_CI_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/S6CI/${S20_ANG_NFC}" GG_APP_DIR="$TMPDIR_TEST/s6ci/${S20_ANG_SIGN}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S6_DARWIN_CI_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/S6CI/${S20_NEQ}" GG_APP_DIR="$TMPDIR_TEST/S6CI/${S20_EQ_SLASH}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S6_DARWIN_CI_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/S6CI/${S20_CJK_COMPAT}" GG_APP_DIR="$TMPDIR_TEST/S6CI/${S20_CJK_UNIFIED}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S6_DARWIN_CI_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/S6CI/${S24_COMP_A}" GG_APP_DIR="$TMPDIR_TEST/S6CI/${S24_COMP_B}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	[ ! -e "$OV_CANARY_HIT" ] && [ ! -e "$TMPDIR_TEST/S6CI" ] && [ ! -e "$TMPDIR_TEST/s6ci" ]; then
	pass "S6 + S20 Darwin case-insensitive APFS diskutil rejects folded and standard-NFD overlaps without writes"
else
	fail "S6 + S20 Darwin case-insensitive APFS test failed"
fi

S20_DARWIN_JHFS_SHIM="$TMPDIR_TEST/s20-darwin-jhfs-shim"
mkdir -p "$S20_DARWIN_JHFS_SHIM"
cp "$S6_DARWIN_SHIM/uname" "$S20_DARWIN_JHFS_SHIM/uname"
cat >"$S20_DARWIN_JHFS_SHIM/diskutil" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "info" ]; then
	printf '   File System Personality:  Journaled HFS+\n'
	printf '   Name (User Visible):      Mac OS Extended (Journaled)\n'
	exit 0
fi
exit 1
EOF
chmod 755 "$S20_DARWIN_JHFS_SHIM/diskutil"
if PATH="$S20_DARWIN_JHFS_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/S20JHFS/${S20_NEQ}" GG_APP_DIR="$TMPDIR_TEST/S20JHFS/${S20_EQ_SLASH}" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/s20-jhfs-neq.err" &&
	PATH="$S20_DARWIN_JHFS_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/S20JHFS/${S20_CJK_COMPAT}" GG_APP_DIR="$TMPDIR_TEST/S20JHFS/${S20_CJK_UNIFIED}" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/s20-jhfs-cjk.err" &&
	! PATH="$S20_DARWIN_JHFS_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/S20JHFS/Bin" GG_APP_DIR="$TMPDIR_TEST/s20jhfs/bin" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S20_DARWIN_JHFS_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/S20JHFS/${S16_NFC_LOW}" GG_APP_DIR="$TMPDIR_TEST/S20JHFS/${S20_CAFE_NFD}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S20_DARWIN_JHFS_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/S20JHFS/${S24_COMP_A}" GG_APP_DIR="$TMPDIR_TEST/S20JHFS/${S24_COMP_B}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	[ ! -e "$OV_CANARY_HIT" ] && [ ! -e "$TMPDIR_TEST/S20JHFS" ] && [ ! -e "$TMPDIR_TEST/s20jhfs" ]; then
	pass "S20 Darwin case-insensitive Journaled HFS+ preserves TN1150 non-decomposing ranges whilst rejecting case, NFD and reordered combining overlaps"
else
	fail "S20 Darwin case-insensitive Journaled HFS+ test failed: $(cat "$TMPDIR_TEST/s20-jhfs-neq.err" "$TMPDIR_TEST/s20-jhfs-cjk.err" 2>/dev/null || true)"
fi

S16_CS_ROOT="$TMPDIR_TEST/s16-cs"
mkdir -p "$S16_CS_ROOT"
S16_DARWIN_CS_SHIM="$TMPDIR_TEST/s16-darwin-cs-shim"
mkdir -p "$S16_DARWIN_CS_SHIM"
cp "$S6_DARWIN_SHIM/uname" "$S16_DARWIN_CS_SHIM/uname"
cat >"$S16_DARWIN_CS_SHIM/df" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "-P" ]; then
	shift
	if [ "${1:-}" = "--" ]; then
		shift
	fi
	if [ -d "${1:-}" ] && [ "${1:-}" != "/" ]; then
		printf 'Filesystem 512-blocks Used Available Capacity Mounted on\n'
		printf '/dev/disk99s1 1000000 500000 500000 50%% /\n'
		exit 0
	fi
fi
exit 1
EOF
chmod 755 "$S16_DARWIN_CS_SHIM/df"
cat >"$S16_DARWIN_CS_SHIM/diskutil" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "info" ] && [ "${2:-}" = "/dev/disk99s1" ]; then
	printf '   File System Personality:  Case-sensitive APFS\n'
	printf '   Name (User Visible):      APFS (Case-sensitive)\n'
	exit 0
fi
exit 1
EOF
chmod 755 "$S16_DARWIN_CS_SHIM/diskutil"
if PATH="$S16_DARWIN_CS_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_CS_ROOT/Bin" GG_APP_DIR="$S16_CS_ROOT/bin" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/s16-cs-ok.err" &&
	PATH="$S16_DARWIN_CS_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_CS_ROOT/${S16_NFC_LOW}" GG_APP_DIR="$S16_CS_ROOT/${S6_U_NFD}" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/s16-cs-uni.err" &&
	! PATH="$S16_DARWIN_CS_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_CS_ROOT/${S20_ANG_NFC}" GG_APP_DIR="$S16_CS_ROOT/${S20_ANG_SIGN}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S16_DARWIN_CS_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_CS_ROOT/${S20_NEQ}" GG_APP_DIR="$S16_CS_ROOT/${S20_EQ_SLASH}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S16_DARWIN_CS_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_CS_ROOT/${S20_CJK_COMPAT}" GG_APP_DIR="$S16_CS_ROOT/${S20_CJK_UNIFIED}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S16_DARWIN_CS_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_CS_ROOT/${S24_COMP_A}" GG_APP_DIR="$S16_CS_ROOT/${S24_COMP_B}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S16_DARWIN_CS_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_CS_ROOT/${S16_NFC_SAME}" GG_APP_DIR="$S16_CS_ROOT/${S6_U_NFD}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S16_DARWIN_CS_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_CS_ROOT/Bin" GG_APP_DIR="$S16_CS_ROOT/Bin/sub" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	[ ! -e "$OV_CANARY_HIT" ] && [ ! -e "$S16_CS_ROOT/Bin" ] && [ ! -e "$S16_CS_ROOT/bin" ] &&
	[ ! -e "$S16_CS_ROOT/${S16_NFC_LOW}" ] && [ ! -e "$S16_CS_ROOT/${S16_NFC_SAME}" ] && [ ! -e "$S16_CS_ROOT/${S6_U_NFD}" ] &&
	[ ! -e "$S16_CS_ROOT/${S20_ANG_NFC}" ] && [ ! -e "$S16_CS_ROOT/${S20_ANG_SIGN}" ] &&
	[ ! -e "$S16_CS_ROOT/${S20_NEQ}" ] && [ ! -e "$S16_CS_ROOT/${S20_EQ_SLASH}" ] &&
	[ ! -e "$S16_CS_ROOT/${S20_CJK_COMPAT}" ] && [ ! -e "$S16_CS_ROOT/${S20_CJK_UNIFIED}" ] &&
	[ ! -e "$S16_CS_ROOT/${S24_COMP_A}" ] && [ ! -e "$S16_CS_ROOT/${S24_COMP_B}" ]; then
	pass "S16 + S20 Darwin case-sensitive APFS accepts distinct case whilst rejecting standard NFD overlaps (Angstrom, U+2260, U+F900, reordered combining marks) without writes"
else
	fail "S16 Darwin case-sensitive APFS test failed: $(cat "$TMPDIR_TEST/s16-cs-ok.err" "$TMPDIR_TEST/s16-cs-uni.err" 2>/dev/null || true)"
fi

S16_DARWIN_HFSX_SHIM="$TMPDIR_TEST/s16-darwin-hfsx-shim"
mkdir -p "$S16_DARWIN_HFSX_SHIM"
cp "$S6_DARWIN_SHIM/uname" "$S16_DARWIN_HFSX_SHIM/uname"
cp "$S16_DARWIN_CS_SHIM/df" "$S16_DARWIN_HFSX_SHIM/df"
cat >"$S16_DARWIN_HFSX_SHIM/diskutil" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "info" ] && [ "${2:-}" = "/dev/disk99s1" ]; then
	printf '   File System Personality:  Case-sensitive Journaled HFS+\n'
	printf '   Name (User Visible):      Mac OS Extended (Case-sensitive, Journaled)\n'
	exit 0
fi
exit 1
EOF
chmod 755 "$S16_DARWIN_HFSX_SHIM/diskutil"
if PATH="$S16_DARWIN_HFSX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_CS_ROOT/Bin" GG_APP_DIR="$S16_CS_ROOT/bin" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/s16-hfsx-ok.err" &&
	PATH="$S16_DARWIN_HFSX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_CS_ROOT/${S16_NFC_LOW}" GG_APP_DIR="$S16_CS_ROOT/${S6_U_NFD}" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/s16-hfsx-uni.err" &&
	PATH="$S16_DARWIN_HFSX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_CS_ROOT/${S20_ANG_NFC}" GG_APP_DIR="$S16_CS_ROOT/${S20_ANG_SIGN}" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/s16-hfsx-ang.err" &&
	PATH="$S16_DARWIN_HFSX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_CS_ROOT/${S20_NEQ}" GG_APP_DIR="$S16_CS_ROOT/${S20_EQ_SLASH}" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/s16-hfsx-neq.err" &&
	PATH="$S16_DARWIN_HFSX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_CS_ROOT/${S20_CJK_COMPAT}" GG_APP_DIR="$S16_CS_ROOT/${S20_CJK_UNIFIED}" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/s16-hfsx-cjk.err" &&
	! PATH="$S16_DARWIN_HFSX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_CS_ROOT/${S16_NFC_SAME}" GG_APP_DIR="$S16_CS_ROOT/${S6_U_NFD}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S16_DARWIN_HFSX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_CS_ROOT/${S24_COMP_A}" GG_APP_DIR="$S16_CS_ROOT/${S24_COMP_B}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	[ ! -e "$OV_CANARY_HIT" ] && [ ! -e "$S16_CS_ROOT/Bin" ] && [ ! -e "$S16_CS_ROOT/bin" ] &&
	[ ! -e "$S16_CS_ROOT/${S16_NFC_LOW}" ] && [ ! -e "$S16_CS_ROOT/${S16_NFC_SAME}" ] && [ ! -e "$S16_CS_ROOT/${S6_U_NFD}" ] &&
	[ ! -e "$S16_CS_ROOT/${S20_ANG_NFC}" ] && [ ! -e "$S16_CS_ROOT/${S20_ANG_SIGN}" ] &&
	[ ! -e "$S16_CS_ROOT/${S20_NEQ}" ] && [ ! -e "$S16_CS_ROOT/${S20_EQ_SLASH}" ] &&
	[ ! -e "$S16_CS_ROOT/${S20_CJK_COMPAT}" ] && [ ! -e "$S16_CS_ROOT/${S20_CJK_UNIFIED}" ] &&
	[ ! -e "$S16_CS_ROOT/${S24_COMP_A}" ] && [ ! -e "$S16_CS_ROOT/${S24_COMP_B}" ]; then
	pass "S16 + S20 + S24 Darwin case-sensitive HFS+ accepts distinct case and TN1150 pairs whilst rejecting NFC/NFD and reordered combining mark overlaps"
else
	fail "S16 Darwin case-sensitive HFS+ test failed: $(cat "$TMPDIR_TEST/s16-hfsx-ok.err" "$TMPDIR_TEST/s16-hfsx-uni.err" "$TMPDIR_TEST/s16-hfsx-ang.err" "$TMPDIR_TEST/s16-hfsx-neq.err" "$TMPDIR_TEST/s16-hfsx-cjk.err" 2>/dev/null || true)"
fi

# Unshimmed Darwin host CI and case-sensitive APFS / HFS+ real volume tests (hdiutil)
DARWIN_APFS_MNT=""
if [ "$("$REAL_UNAME" -s)" = "Darwin" ] && command -v hdiutil >/dev/null 2>&1; then
	mkdir -p "$TMPDIR_TEST/DarwinHostProbe"
	if [ -d "$TMPDIR_TEST/darwinhostprobe" ]; then
		if ! PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/DarwinHostCase/Bin" GG_APP_DIR="$TMPDIR_TEST/darwinhostcase/bin" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
			! PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/DarwinHostCase/${S6_U_NFC}/Bin" GG_APP_DIR="$TMPDIR_TEST/darwinhostcase/${S6_U_NFD}/bin" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
			! PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/DarwinHostProbe/Bin" GG_APP_DIR="$TMPDIR_TEST/darwinhostprobe/bin" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
			[ ! -e "$OV_CANARY_HIT" ] && [ ! -e "$TMPDIR_TEST/DarwinHostCase" ] && [ ! -e "$TMPDIR_TEST/darwinhostcase" ] &&
			[ ! -e "$TMPDIR_TEST/DarwinHostProbe/Bin" ] && [ ! -e "$TMPDIR_TEST/darwinhostprobe/bin" ]; then
			pass "real Darwin host case-insensitive volume rejects ASCII and NFC/NFD case-folded overlaps without writes"
		else
			fail "real Darwin host case-insensitive volume check failed"
		fi
	fi
	run_darwin_real_vol_test() {
		vol_tag="$1"
		vol_fs="$2"
		vol_img="$TMPDIR_TEST/darwin-${vol_tag}.dmg"
		vol_mnt="$TMPDIR_TEST/darwin-mnt-${vol_tag}"
		vol_log="$TMPDIR_TEST/hdiutil-${vol_tag}.log"
		mkdir -p "$vol_mnt"
		vol_mnt=$(cd -P -- "$vol_mnt" && pwd -P)
		if ! hdiutil create -size 32m -fs "$vol_fs" -volname "gg-${vol_tag}" "$vol_img" >"$vol_log" 2>&1; then
			fail "real Darwin hdiutil create ($vol_fs) failed: $(cat "$vol_log" 2>/dev/null || true)"
			return 0
		fi
		if ! hdiutil attach -nobrowse -noverify -mountpoint "$vol_mnt" "$vol_img" >>"$vol_log" 2>&1; then
			fail "real Darwin hdiutil attach ($vol_fs) failed: $(cat "$vol_log" 2>/dev/null || true)"
			return 0
		fi
		DARWIN_MOUNTS="${vol_mnt}${NL}${DARWIN_MOUNTS}"
		if [ "$vol_tag" = "apfs" ]; then
			DARWIN_APFS_MNT="$vol_mnt"
		fi
		mkdir -p "$vol_mnt/sub" "$vol_mnt/fs-probe" "$TMPDIR_TEST/DarwinHostExisting"
		if PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$vol_mnt/sub/Bin" GG_APP_DIR="$vol_mnt/sub/bin" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/real-${vol_tag}-ok.err" &&
			PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$vol_mnt/sub/${S16_NFC_LOW}" GG_APP_DIR="$vol_mnt/sub/${S6_U_NFD}" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/real-${vol_tag}-uni.err" &&
			! PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$vol_mnt/sub/${S16_NFC_SAME}" GG_APP_DIR="$vol_mnt/sub/${S6_U_NFD}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
			! PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$vol_mnt/sub/Bin" GG_APP_DIR="$vol_mnt/sub/Bin/nest" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
			PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/DarwinHostMix/Bin" GG_APP_DIR="$vol_mnt/sub/bin" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/real-${vol_tag}-mix1.err" &&
			PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/DarwinHostExisting" GG_APP_DIR="$vol_mnt/sub/Bin" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/real-${vol_tag}-mix2.err" &&
			[ ! -e "$OV_CANARY_HIT" ] && [ ! -e "$vol_mnt/sub/Bin" ] && [ ! -e "$vol_mnt/sub/bin" ] &&
			[ ! -e "$vol_mnt/sub/${S16_NFC_LOW}" ] && [ ! -e "$vol_mnt/sub/${S16_NFC_SAME}" ] && [ ! -e "$vol_mnt/sub/${S6_U_NFD}" ] &&
			[ ! -e "$TMPDIR_TEST/DarwinHostMix" ]; then
			pass "real Darwin $vol_fs volume passes nested case checks, rejects NFC/NFD same-case, and accepts mixed host/mount paths"
		else
			fail "real Darwin $vol_fs volume check failed: $(cat "$TMPDIR_TEST/real-${vol_tag}-ok.err" "$TMPDIR_TEST/real-${vol_tag}-uni.err" "$TMPDIR_TEST/real-${vol_tag}-mix1.err" "$TMPDIR_TEST/real-${vol_tag}-mix2.err" 2>/dev/null || true)"
		fi
		if [ "$vol_tag" = "apfs" ]; then
			if mkdir "$vol_mnt/fs-probe/${S20_ANG_NFC}" "$vol_mnt/fs-probe/${S20_NEQ}" "$vol_mnt/fs-probe/${S20_CJK_COMPAT}" "$vol_mnt/fs-probe/${S24_COMP_A}" &&
				[ -d "$vol_mnt/fs-probe/${S20_ANG_SIGN}" ] && [ -d "$vol_mnt/fs-probe/${S20_EQ_SLASH}" ] && [ -d "$vol_mnt/fs-probe/${S20_CJK_UNIFIED}" ] && [ -d "$vol_mnt/fs-probe/${S24_COMP_B}" ] &&
				! PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$vol_mnt/sub/${S20_ANG_NFC}" GG_APP_DIR="$vol_mnt/sub/${S20_ANG_SIGN}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
				! PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$vol_mnt/sub/${S20_NEQ}" GG_APP_DIR="$vol_mnt/sub/${S20_EQ_SLASH}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
				! PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$vol_mnt/sub/${S20_CJK_COMPAT}" GG_APP_DIR="$vol_mnt/sub/${S20_CJK_UNIFIED}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
				! PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$vol_mnt/sub/${S24_COMP_A}" GG_APP_DIR="$vol_mnt/sub/${S24_COMP_B}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
				[ ! -e "$OV_CANARY_HIT" ] &&
				[ ! -e "$vol_mnt/sub/${S20_ANG_NFC}" ] && [ ! -e "$vol_mnt/sub/${S20_ANG_SIGN}" ] &&
				[ ! -e "$vol_mnt/sub/${S20_NEQ}" ] && [ ! -e "$vol_mnt/sub/${S20_EQ_SLASH}" ] &&
				[ ! -e "$vol_mnt/sub/${S20_CJK_COMPAT}" ] && [ ! -e "$vol_mnt/sub/${S20_CJK_UNIFIED}" ] &&
				[ ! -e "$vol_mnt/sub/${S24_COMP_A}" ] && [ ! -e "$vol_mnt/sub/${S24_COMP_B}" ]; then
				pass "real Darwin $vol_fs kernel collides NFD pairs (Angstrom, U+2260, U+F900, reordered combining marks) and install.sh rejects them"
			else
				fail "real Darwin $vol_fs NFD parity check failed"
			fi
		else
			if mkdir "$vol_mnt/fs-probe/${S20_ANG_NFC}" "$vol_mnt/fs-probe/${S20_NEQ}" "$vol_mnt/fs-probe/${S20_CJK_COMPAT}" "$vol_mnt/fs-probe/${S24_COMP_A}" &&
				[ ! -d "$vol_mnt/fs-probe/${S20_ANG_SIGN}" ] && [ ! -d "$vol_mnt/fs-probe/${S20_EQ_SLASH}" ] && [ ! -d "$vol_mnt/fs-probe/${S20_CJK_UNIFIED}" ] &&
				[ -d "$vol_mnt/fs-probe/${S24_COMP_B}" ] &&
				mkdir "$vol_mnt/fs-probe/${S20_ANG_SIGN}" "$vol_mnt/fs-probe/${S20_EQ_SLASH}" "$vol_mnt/fs-probe/${S20_CJK_UNIFIED}" &&
				PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$vol_mnt/sub/${S20_ANG_NFC}" GG_APP_DIR="$vol_mnt/sub/${S20_ANG_SIGN}" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/real-${vol_tag}-ang.err" &&
				PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$vol_mnt/sub/${S20_NEQ}" GG_APP_DIR="$vol_mnt/sub/${S20_EQ_SLASH}" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/real-${vol_tag}-neq.err" &&
				PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$vol_mnt/sub/${S20_CJK_COMPAT}" GG_APP_DIR="$vol_mnt/sub/${S20_CJK_UNIFIED}" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/real-${vol_tag}-cjk.err" &&
				! PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$vol_mnt/sub/${S24_COMP_A}" GG_APP_DIR="$vol_mnt/sub/${S24_COMP_B}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
				[ ! -e "$OV_CANARY_HIT" ] &&
				[ ! -e "$vol_mnt/sub/${S20_ANG_NFC}" ] && [ ! -e "$vol_mnt/sub/${S20_ANG_SIGN}" ] &&
				[ ! -e "$vol_mnt/sub/${S20_NEQ}" ] && [ ! -e "$vol_mnt/sub/${S20_EQ_SLASH}" ] &&
				[ ! -e "$vol_mnt/sub/${S20_CJK_COMPAT}" ] && [ ! -e "$vol_mnt/sub/${S20_CJK_UNIFIED}" ] &&
				[ ! -e "$vol_mnt/sub/${S24_COMP_A}" ] && [ ! -e "$vol_mnt/sub/${S24_COMP_B}" ]; then
				pass "real Darwin $vol_fs kernel preserves TN1150 pairs (Angstrom, U+2260, U+F900) whilst colliding reordered combining marks and install.sh matches"
			else
				fail "real Darwin $vol_fs TN1150 parity check failed: $(cat "$TMPDIR_TEST/real-${vol_tag}-ang.err" "$TMPDIR_TEST/real-${vol_tag}-neq.err" "$TMPDIR_TEST/real-${vol_tag}-cjk.err" 2>/dev/null || true)"
			fi
		fi
		if [ -d "$TMPDIR_TEST/darwinhostprobe" ]; then
			vol_parent="${vol_mnt%/*}"
			if PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$vol_parent/DARWIN-MNT-${vol_tag}/sub/Bin" GG_APP_DIR="$vol_mnt/sub/bin" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/real-${vol_tag}-cimix.err" &&
				! PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$vol_parent/DARWIN-MNT-${vol_tag}/sub/Bin" GG_APP_DIR="$vol_mnt/sub/Bin" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
				[ ! -e "$OV_CANARY_HIT" ] && [ ! -e "$vol_mnt/sub/Bin" ] && [ ! -e "$vol_mnt/sub/bin" ]; then
				pass "real Darwin CI host + $vol_fs mount preserves CS semantics inside $vol_mnt regardless of mountpoint case"
			else
				fail "real Darwin CI host + $vol_fs mount mixed check failed: $(cat "$TMPDIR_TEST/real-${vol_tag}-cimix.err" 2>/dev/null || true)"
			fi
		fi
	}
	run_darwin_real_vol_test "apfs" "Case-sensitive APFS"
	run_darwin_real_vol_test "hfsx" "Case-sensitive HFS+"
	if [ -n "$DARWIN_APFS_MNT" ]; then
		DARWIN_CI_SUB_MNT="$DARWIN_APFS_MNT/MountCI"
		DARWIN_CI_SUB_LOG="$TMPDIR_TEST/hdiutil-cisub.log"
		DARWIN_CI_SUB_FS=""
		: >"$DARWIN_CI_SUB_LOG"
		mkdir -p "$DARWIN_CI_SUB_MNT"
		for cisub_spec in "JHFS+:8m:jhfs" "APFS:32m:apfs"; do
			cisub_fs="${cisub_spec%%:*}"
			cisub_rest="${cisub_spec#*:}"
			cisub_sz="${cisub_rest%%:*}"
			cisub_tag="${cisub_rest#*:}"
			cisub_img="$TMPDIR_TEST/darwin-ci-sub-${cisub_tag}.dmg"
			rm -f "$cisub_img"
			printf '==> try %s (%s)\n' "$cisub_fs" "$cisub_sz" >>"$DARWIN_CI_SUB_LOG"
			if hdiutil create -size "$cisub_sz" -fs "$cisub_fs" -volname "gg-ci-sub" "$cisub_img" >>"$DARWIN_CI_SUB_LOG" 2>&1 &&
				hdiutil attach -nobrowse -noverify -mountpoint "$DARWIN_CI_SUB_MNT" "$cisub_img" >>"$DARWIN_CI_SUB_LOG" 2>&1; then
				DARWIN_CI_SUB_FS="$cisub_fs"
				break
			fi
			hdiutil detach -force "$DARWIN_CI_SUB_MNT" >/dev/null 2>&1 || true
		done
		if [ -n "$DARWIN_CI_SUB_FS" ]; then
			DARWIN_MOUNTS="${DARWIN_CI_SUB_MNT}${NL}${DARWIN_MOUNTS}"
			if PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$DARWIN_CI_SUB_MNT/Foo" GG_APP_DIR="$DARWIN_APFS_MNT/mountci/Foo" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/real-mix-ci.err" &&
				! PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$DARWIN_CI_SUB_MNT/Foo" GG_APP_DIR="$DARWIN_CI_SUB_MNT/foo" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
				[ ! -e "$OV_CANARY_HIT" ] && [ ! -e "$DARWIN_CI_SUB_MNT/Foo" ] && [ ! -e "$DARWIN_CI_SUB_MNT/foo" ] && [ ! -e "$DARWIN_APFS_MNT/mountci" ]; then
				pass "real Darwin nested $DARWIN_CI_SUB_FS (CI) inside Case-sensitive APFS accepts MountCI/Foo vs mountci/Foo whilst rejecting MountCI/Foo vs MountCI/foo"
			else
				fail "real Darwin nested CI-in-CS mount test failed: $(cat "$TMPDIR_TEST/real-mix-ci.err" 2>/dev/null || true)"
			fi
		else
			rmdir "$DARWIN_CI_SUB_MNT" 2>/dev/null || true
			printf '  SKIP: real Darwin nested DMG-in-DMG CI-in-CS attach unavailable on host: %s\n' "$(tr '\n' ' ' <"$DARWIN_CI_SUB_LOG" 2>/dev/null || true)"
		fi
	fi
fi

# S16_MIXED: shimmed mixed-sensitivity mount boundary and existing-subdir tests
S16_MIX_CI_ROOT="$TMPDIR_TEST/s16-mix-ci"
mkdir -p "$S16_MIX_CI_ROOT/CsMount" "$S16_MIX_CI_ROOT/Sub"
if [ -n "$DARWIN_APFS_MNT" ]; then
	S16_MIX_CS_ROOT="$DARWIN_APFS_MNT/s16-mix-cs"
else
	S16_MIX_CS_ROOT="$TMPDIR_TEST/s16-mix-cs"
fi
mkdir -p "$S16_MIX_CS_ROOT"
S16_MIX_SHIM="$TMPDIR_TEST/s16-mix-shim"
mkdir -p "$S16_MIX_SHIM"
cp "$S6_DARWIN_SHIM/uname" "$S16_MIX_SHIM/uname"
cat >"$S16_MIX_SHIM/df" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "-P" ]; then
	shift
	if [ "${1:-}" = "--" ]; then
		shift
	fi
	if [ -d "${1:-}" ] && [ "${1:-}" != "/" ]; then
		printf 'Filesystem 512-blocks Used Available Capacity Mounted on\n'
		case "$1" in
		*/s16-mix-cs/MountCI | */s16-mix-cs/MountCI/*)
			printf '/dev/disk88s2 1000000 500000 500000 50%% /\n'
			;;
		*/s16-mix-cs | */s16-mix-cs/*)
			printf '/dev/disk88s1 1000000 500000 500000 50%% /\n'
			;;
		*/s16-mix-ci/CsMount | */s16-mix-ci/CsMount/*)
			printf '/dev/disk88s1 1000000 500000 500000 50%% /\n'
			;;
		*)
			printf '/dev/disk88s2 1000000 500000 500000 50%% /\n'
			;;
		esac
		exit 0
	fi
fi
exit 1
EOF
chmod 755 "$S16_MIX_SHIM/df"
cat >"$S16_MIX_SHIM/diskutil" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "info" ]; then
	case "${2:-}" in
	/dev/disk88s1)
		printf '   File System Personality:  Case-sensitive APFS\n'
		printf '   Name (User Visible):      APFS (Case-sensitive)\n'
		exit 0
		;;
	/dev/disk88s2)
		printf '   File System Personality:  APFS\n'
		printf '   Name (User Visible):      APFS\n'
		exit 0
		;;
	esac
fi
exit 1
EOF
chmod 755 "$S16_MIX_SHIM/diskutil"

if PATH="$S16_MIX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_MIX_CI_ROOT/CsMount/Bin" GG_APP_DIR="$S16_MIX_CI_ROOT/CsMount/bin" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/s16-mix-ci-ok.err" &&
	PATH="$S16_MIX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_MIX_CI_ROOT/CsMount/${S16_NFC_LOW}" GG_APP_DIR="$S16_MIX_CI_ROOT/CsMount/${S6_U_NFD}" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/s16-mix-ci-uni.err" &&
	! PATH="$S16_MIX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_MIX_CI_ROOT/CsMount/${S20_ANG_NFC}" GG_APP_DIR="$S16_MIX_CI_ROOT/CsMount/${S20_ANG_SIGN}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S16_MIX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_MIX_CI_ROOT/CsMount/${S20_NEQ}" GG_APP_DIR="$S16_MIX_CI_ROOT/CsMount/${S20_EQ_SLASH}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S16_MIX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_MIX_CI_ROOT/CsMount/${S20_CJK_COMPAT}" GG_APP_DIR="$S16_MIX_CI_ROOT/CsMount/${S20_CJK_UNIFIED}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S16_MIX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_MIX_CI_ROOT/CsMount/${S16_NFC_SAME}" GG_APP_DIR="$S16_MIX_CI_ROOT/CsMount/${S6_U_NFD}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S16_MIX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_MIX_CI_ROOT/Sub" GG_APP_DIR="$S16_MIX_CI_ROOT/sub" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	! PATH="$S16_MIX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_MIX_CI_ROOT/Sub" GG_APP_DIR="$S16_MIX_CI_ROOT/sub/app" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	[ ! -e "$OV_CANARY_HIT" ] && [ ! -e "$S16_MIX_CI_ROOT/sub/app" ] &&
	[ ! -e "$S16_MIX_CI_ROOT/CsMount/Bin" ] && [ ! -e "$S16_MIX_CI_ROOT/CsMount/bin" ] &&
	[ ! -e "$S16_MIX_CI_ROOT/CsMount/${S16_NFC_LOW}" ] && [ ! -e "$S16_MIX_CI_ROOT/CsMount/${S16_NFC_SAME}" ] && [ ! -e "$S16_MIX_CI_ROOT/CsMount/${S6_U_NFD}" ] &&
	[ ! -e "$S16_MIX_CI_ROOT/CsMount/${S20_ANG_NFC}" ] && [ ! -e "$S16_MIX_CI_ROOT/CsMount/${S20_ANG_SIGN}" ] &&
	[ ! -e "$S16_MIX_CI_ROOT/CsMount/${S20_NEQ}" ] && [ ! -e "$S16_MIX_CI_ROOT/CsMount/${S20_EQ_SLASH}" ] &&
	[ ! -e "$S16_MIX_CI_ROOT/CsMount/${S20_CJK_COMPAT}" ] && [ ! -e "$S16_MIX_CI_ROOT/CsMount/${S20_CJK_UNIFIED}" ]; then
	pass "S16_MIXED CS APFS mount inside CI root accepts Bin vs bin, rejects standard NFD overlaps (Angstrom, U+2260, U+F900) and rejects CI parent Sub vs sub"
else
	fail "S16_MIXED CI-root check failed: $(cat "$TMPDIR_TEST/s16-mix-ci-ok.err" "$TMPDIR_TEST/s16-mix-ci-uni.err" 2>/dev/null || true)"
fi

mkdir -p "$S16_MIX_CS_ROOT/CaseProbe"
if [ ! -d "$S16_MIX_CS_ROOT/caseprobe" ]; then
	mkdir -p "$S16_MIX_CS_ROOT/MountCI"
	if PATH="$S16_MIX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_MIX_CS_ROOT/MountCI/Foo" GG_APP_DIR="$S16_MIX_CS_ROOT/mountci/Foo" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/s16-mix-cs1.err" &&
		! PATH="$S16_MIX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_MIX_CS_ROOT/MountCI/Foo" GG_APP_DIR="$S16_MIX_CS_ROOT/MountCI/foo" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
		mkdir -p "$S16_MIX_CS_ROOT/mountci" &&
		PATH="$S16_MIX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_MIX_CS_ROOT/MountCI/Foo" GG_APP_DIR="$S16_MIX_CS_ROOT/mountci/Foo" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/s16-mix-cs2.err" &&
		PATH="$S16_MIX_SHIM:$OV_CANARY:$PATH" GG_INSTALL_DIR="$S16_MIX_CS_ROOT/MountCI" GG_APP_DIR="$S16_MIX_CS_ROOT/mountci" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/s16-mix-cs3.err" &&
		[ ! -e "$OV_CANARY_HIT" ] && [ ! -e "$S16_MIX_CS_ROOT/MountCI/Foo" ] && [ ! -e "$S16_MIX_CS_ROOT/MountCI/foo" ] && [ ! -e "$S16_MIX_CS_ROOT/mountci/Foo" ]; then
		pass "S16_MIXED CI mount inside CS root accepts MountCI/Foo vs mountci/Foo (nonexistent and existing) whilst rejecting MountCI/Foo vs MountCI/foo"
	else
		fail "S16_MIXED CS-root check failed: $(cat "$TMPDIR_TEST/s16-mix-cs1.err" "$TMPDIR_TEST/s16-mix-cs2.err" "$TMPDIR_TEST/s16-mix-cs3.err" 2>/dev/null || true)"
	fi
fi

detach_darwin_mounts || true

# S12: trailing/embedded newline and CR rejection prevents path redirection
S12_APP_CLEAN="$TMPDIR_TEST/s12-app"
S12_APP_NL="${S12_APP_CLEAN}${NL}"
S12_BIN_CLEAN="$TMPDIR_TEST/s12-bin"
S12_BIN_NL="${S12_BIN_CLEAN}${NL}"
S12_SYM_NL="$TMPDIR_TEST/s12-sym-nl"
CR=$(printf '\r')
mkdir -p "$S12_APP_CLEAN" "$S12_APP_NL" "$S12_BIN_CLEAN"
printf 'S12_CLEAN\n' >"$S12_APP_CLEAN/marker"
printf 'S12_NL_DIR\n' >"$S12_APP_NL/marker"
printf 'S12_CLEAN_BIN\n' >"$S12_BIN_CLEAN/trail"
ln -s "$S12_APP_NL" "$S12_SYM_NL"
if PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/s12-out" GG_APP_DIR="$S12_APP_NL" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s12-app.err" ||
	PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$S12_BIN_NL" GG_APP_DIR="$TMPDIR_TEST/s12-other-app" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s12-bin.err" ||
	PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/s12-out" GG_APP_DIR="$S12_SYM_NL" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s12-sym.err" ||
	PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/s12-out" GG_APP_DIR="$TMPDIR_TEST/s12-emb${NL}app" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s12-emb.err" ||
	PATH="$OV_CANARY:$PATH" GG_INSTALL_DIR="$TMPDIR_TEST/s12-out" GG_APP_DIR="$TMPDIR_TEST/s12-cr${CR}" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s12-cr.err" ||
	[ -e "$OV_CANARY_HIT" ] || [ -e "$TMPDIR_TEST/s12-out" ] || [ -e "$TMPDIR_TEST/s12-other-app" ] ||
	[ "$(cat "$S12_APP_CLEAN/marker")" != "S12_CLEAN" ] || [ "$(cat "$S12_APP_NL/marker")" != "S12_NL_DIR" ] ||
	[ "$(cat "$S12_BIN_CLEAN/trail")" != "S12_CLEAN_BIN" ]; then
	fail "S12 newline/CR directory test allowed installation or modified sibling directory"
elif grep -q 'newline or carriage-return' "$TMPDIR_TEST/s12-app.err" &&
	grep -q 'newline or carriage-return' "$TMPDIR_TEST/s12-sym.err"; then
	pass "S12 newline/CR paths and symlinks to newline targets rejected without touching sibling dirs"
else
	fail "S12 unexpected diagnostics: $(cat "$TMPDIR_TEST/s12-app.err" "$TMPDIR_TEST/s12-sym.err")"
fi

if GG_INSTALL_METHOD=bogus "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>&1; then
	fail "invalid GG_INSTALL_METHOD accepted"
else
	pass "invalid GG_INSTALL_METHOD rejected"
fi

TOOLS_MISSING_PATH="$TMPDIR_TEST/missing-tools-path"
mkdir -p "$TOOLS_MISSING_PATH"
ln -s "$REAL_UNAME" "$TOOLS_MISSING_PATH/uname"
ln -s "$REAL_HEAD" "$TOOLS_MISSING_PATH/head"
if PATH="$TOOLS_MISSING_PATH" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/missing-auto.err"; then
	fail "--check should fail when release and source tools are absent"
elif grep -q 'neither release tools (missing:.*curl.*) nor source tools (missing:.*git.*) are ready' "$TMPDIR_TEST/missing-auto.err"; then
	pass "--check detects missing release/source tools with uname present"
else
	fail "--check unexpected missing-tools diagnostic: $(cat "$TMPDIR_TEST/missing-auto.err")"
fi

TOOLS_SRC_NOCURL="$TMPDIR_TEST/src-nocurl-path"
mkdir -p "$TOOLS_SRC_NOCURL"
ln -s "$REAL_UNAME" "$TOOLS_SRC_NOCURL/uname"
ln -s "$REAL_HEAD" "$TOOLS_SRC_NOCURL/head"
ln -s "$REAL_GIT" "$TOOLS_SRC_NOCURL/git"
ln -s "$REAL_NODE" "$TOOLS_SRC_NOCURL/node"
if command -v npm >/dev/null 2>&1; then
	ln -s "$(command -v npm)" "$TOOLS_SRC_NOCURL/npm"
else
	printf '#!/bin/sh\nexit 0\n' >"$TOOLS_SRC_NOCURL/npm"
	chmod 755 "$TOOLS_SRC_NOCURL/npm"
fi
if PATH="$TOOLS_SRC_NOCURL" "$REAL_SH" "$INSTALL_SH" --check >/dev/null 2>"$TMPDIR_TEST/nocurl-auto.err"; then
	fail "--check in auto mode should fail without curl"
elif grep -q 'requires curl' "$TMPDIR_TEST/nocurl-auto.err" &&
	PATH="$TOOLS_SRC_NOCURL" "$REAL_SH" "$INSTALL_SH" --from-source --check >/dev/null 2>&1; then
	pass "--check requires curl in auto mode while --from-source --check passes without curl"
else
	fail "--check curl requirement check failed: $(cat "$TMPDIR_TEST/nocurl-auto.err")"
fi

if GG_DOWNLOAD_URL="http://127.0.0.1:9999/rel" GG_INSTALL_DIR="$TMPDIR_TEST/http-refused" "$REAL_SH" "$INSTALL_SH" 2>"$TMPDIR_TEST/http.err"; then
	fail "plain HTTP GG_DOWNLOAD_URL should fail closed"
else
	if grep -q 'must use HTTPS' "$TMPDIR_TEST/http.err" && [ ! -e "$TMPDIR_TEST/http-refused" ]; then
		pass "plain HTTP GG_DOWNLOAD_URL rejected without writes"
	else
		fail "plain HTTP GG_DOWNLOAD_URL unexpected error: $(cat "$TMPDIR_TEST/http.err")"
	fi
fi

if GG_REPO_URL="ext::sh -c evil" GG_INSTALL_METHOD=source GG_INSTALL_DIR="$TMPDIR_TEST/repo-refused" "$REAL_SH" "$INSTALL_SH" 2>"$TMPDIR_TEST/repo.err"; then
	fail "non-HTTPS GG_REPO_URL should fail closed"
else
	if grep -q 'must use HTTPS' "$TMPDIR_TEST/repo.err" && [ ! -e "$TMPDIR_TEST/repo-refused" ]; then
		pass "non-HTTPS GG_REPO_URL rejected without writes"
	else
		fail "non-HTTPS GG_REPO_URL unexpected error: $(cat "$TMPDIR_TEST/repo.err")"
	fi
fi

echo "==> Building offline release fixtures & mock HTTP server"

FIXTURES="$TMPDIR_TEST/srv"
mkdir -p "$FIXTURES/rel-bin" "$FIXTURES/rel-bundle" "$FIXTURES/rel-gnu" "$FIXTURES/rel-other" "$FIXTURES/rel-bad-smoke"
mkdir -p "$FIXTURES/rel-bad-sum" "$FIXTURES/rel-dup-sum" "$FIXTURES/rel-invalid-hex" "$FIXTURES/rel-bad-tar"
mkdir -p "$FIXTURES/rel-trav" "$FIXTURES/rel-abs" "$FIXTURES/rel-mid" "$FIXTURES/rel-sym" "$FIXTURES/rel-lnk"
mkdir -p "$FIXTURES/rel-star-crlf" "$FIXTURES/rel-bad-wrap-exit" "$FIXTURES/rel-empty-wrap-ver"
mkdir -p "$FIXTURES/rel-bad-graft-staged" "$FIXTURES/rel-bad-graft-wrap" "$FIXTURES/rel-native" "$FIXTURES/rel-native-stale"
mkdir -p "$FIXTURES/rel-suid" "$FIXTURES/rel-sgid" "$FIXTURES/rel-sticky" "$FIXTURES/rel-perm" "$FIXTURES/rel-no-native"
mkdir -p "$FIXTURES/gh/releases-empty" "$FIXTURES/gh/releases-tag" "$FIXTURES/gh/api-404"

RAW_OS=$("$REAL_UNAME" -s)
RAW_ARCH=$("$REAL_UNAME" -m)
case "$RAW_OS" in
Linux) HOST_OS="linux" ;;
Darwin) HOST_OS="darwin" ;;
*) HOST_OS="other" ;;
esac
case "$RAW_ARCH" in
x86_64 | amd64) HOST_ARCH="x86_64" ;;
aarch64 | arm64) HOST_ARCH="aarch64" ;;
*) HOST_ARCH="other" ;;
esac
if [ "$HOST_OS" = "linux" ]; then
	HOST_TARGET="${HOST_ARCH}-unknown-linux-musl"
	ALT_TARGET="${HOST_ARCH}-unknown-linux-gnu"
else
	HOST_TARGET="${HOST_ARCH}-apple-darwin"
	ALT_TARGET="${HOST_ARCH}-apple-darwin"
fi

python3 - "$FIXTURES" "$HOST_TARGET" "$ALT_TARGET" <<'PY'
import hashlib, io, json, os, sys, tarfile, time

fixtures, host_target, alt_target = sys.argv[1:4]
stem_host = f"grievousgreps-{host_target}"
stem_alt = f"grievousgreps-{alt_target}"

def add_bytes(tf, name, data, mode=0o755, mtime=None):
    ti = tarfile.TarInfo(name=name)
    ti.size = len(data)
    ti.mode = mode
    ti.mtime = int(time.time()) if mtime is None else mtime
    tf.addfile(ti, io.BytesIO(data))

def add_dir(tf, name, mode=0o755):
    ti = tarfile.TarInfo(name=name)
    ti.type = tarfile.DIRTYPE
    ti.mode = mode
    ti.mtime = int(time.time())
    tf.addfile(ti)

def write_tar_and_sums(folder, asset, builder, checksum_mode="SHA256SUMS", override_sum=None):
    path = os.path.join(folder, asset)
    with tarfile.open(path, "w:gz") as tf:
        builder(tf)
    with open(path, "rb") as fh:
        digest = hashlib.sha256(fh.read()).hexdigest()
    if override_sum is not None:
        digest = override_sum
    if checksum_mode == "SHA256SUMS":
        with open(os.path.join(folder, "SHA256SUMS"), "w") as sf:
            sf.write(f"{digest}  {asset}\n")
    elif checksum_mode == "per-asset":
        with open(os.path.join(folder, f"{asset}.sha256"), "w") as sf:
            sf.write(f"{digest}  {asset}\n")
    elif checksum_mode == "dup":
        with open(os.path.join(folder, "SHA256SUMS"), "w") as sf:
            sf.write(f"{digest}  {asset}\n{'0'*64}  {asset}\n")
    elif checksum_mode == "star-crlf":
        with open(os.path.join(folder, "SHA256SUMS"), "wb") as sf:
            sf.write(f"{digest} *./{asset}\r\n".encode("ascii"))
    return digest

def build_bin(tf, stem, ver="0.28.0+gg.release"):
    add_dir(tf, stem)
    trail_sh = f"#!/bin/sh\necho 'trail {ver}'\n".encode()
    graft_sh = f"#!/bin/sh\necho 'graft {ver}'\n".encode()
    idx_sh = b"#!/bin/sh\necho 'gg-index 0.1.0'\n"
    add_bytes(tf, f"{stem}/trail", trail_sh, 0o755)
    add_bytes(tf, f"{stem}/graft", graft_sh, 0o755)
    add_bytes(tf, f"{stem}/gg-index", idx_sh, 0o755)

# A release bundle's bin/gg-docs reports whatever its own trail.js reports, as a built one does.
GG_DOCS_MATCHING = b"#!/bin/sh\nprintf 'gg-docs %s\\n' \"$(node \"${0%/bin/gg-docs}/dist/bin/trail.js\" --version)\"\n"

def build_bundle(tf, stem, trail_js=None, graft_js=None, native=GG_DOCS_MATCHING, native_mode=0o755, bin_mode=0o755):
    add_dir(tf, stem)
    add_dir(tf, f"{stem}/dist")
    add_dir(tf, f"{stem}/dist/bin")
    add_bytes(tf, f"{stem}/package.json", b'{"name":"@yungsnat/grievousgreps","version":"0.28.0+gg"}\n', 0o644)
    if trail_js is None:
        trail_js = b"console.log('trail 0.28.0+gg.bundle');\n"
    if graft_js is None:
        graft_js = b"console.log('graft 0.28.0+gg.bundle');\n"
    add_bytes(tf, f"{stem}/dist/bin/trail.js", trail_js, 0o644)
    add_bytes(tf, f"{stem}/dist/bin/graft.js", graft_js, 0o644)
    if native is not None:
        add_dir(tf, f"{stem}/bin", bin_mode)
        add_bytes(tf, f"{stem}/bin/gg-docs", native, native_mode)

def build_bad_smoke(tf, stem):
    add_dir(tf, stem)
    add_bytes(tf, f"{stem}/trail", b"#!/bin/sh\nexit 1\n", 0o755)
    add_bytes(tf, f"{stem}/graft", b"#!/bin/sh\nexit 0\n", 0o755)

write_tar_and_sums(os.path.join(fixtures, "rel-bin"), f"{stem_host}.tar.gz", lambda tf: build_bin(tf, stem_host), "SHA256SUMS")
write_tar_and_sums(os.path.join(fixtures, "rel-bundle"), f"{stem_host}.tar.gz", lambda tf: build_bundle(tf, stem_host), "per-asset")
write_tar_and_sums(
    os.path.join(fixtures, "rel-native"),
    f"{stem_host}.tar.gz",
    lambda tf: build_bundle(tf, stem_host, native=b"#!/bin/sh\necho 'gg-docs trail 0.28.0+gg.bundle'\n"),
    "SHA256SUMS",
)
write_tar_and_sums(
    os.path.join(fixtures, "rel-native-stale"),
    f"{stem_host}.tar.gz",
    lambda tf: build_bundle(tf, stem_host, b"console.log('trail 0.28.0+gg.new');\n", native=b"#!/bin/sh\necho 'gg-docs trail 0.28.0+gg.bundle'\n"),
    "SHA256SUMS",
)
write_tar_and_sums(
    os.path.join(fixtures, "rel-suid"),
    f"{stem_host}.tar.gz",
    lambda tf: build_bundle(tf, stem_host, native=b"#!/bin/sh\necho 'gg-docs trail 0.28.0+gg.bundle'\n", native_mode=0o4755),
    "SHA256SUMS",
)
write_tar_and_sums(os.path.join(fixtures, "rel-sgid"), f"{stem_host}.tar.gz", lambda tf: build_bundle(tf, stem_host, native_mode=0o2755), "SHA256SUMS")
write_tar_and_sums(os.path.join(fixtures, "rel-sticky"), f"{stem_host}.tar.gz", lambda tf: build_bundle(tf, stem_host, bin_mode=0o1755), "SHA256SUMS")
write_tar_and_sums(
    os.path.join(fixtures, "rel-no-native"),
    f"{stem_host}.tar.gz",
    lambda tf: build_bundle(tf, stem_host, b"console.log('trail 0.28.0+gg.nonative');\n", native=None),
    "SHA256SUMS",
)

# Every entry owned by a foreign uid, with group and world write bits, and code older than its stamp.
def build_foreign(tf):
    addfile = tf.addfile
    def foreign(ti, fileobj=None):
        ti.uid = ti.gid = 4242
        ti.uname = ti.gname = "intruder"
        ti.mode |= 0o022
        return addfile(ti, fileobj)
    tf.addfile = foreign
    build_bundle(tf, stem_host, native=b"#!/bin/sh\necho 'gg-docs trail 0.28.0+gg.bundle'\n")
    add_bytes(tf, f"{stem_host}/dist/cli.js", b"// code\n", 0o644, 1_000_000_000)
    add_bytes(tf, f"{stem_host}/dist/build-commit.txt", b"0123456789ab\n", 0o644, 1_000_000_100)

write_tar_and_sums(os.path.join(fixtures, "rel-perm"), f"{stem_host}.tar.gz", build_foreign, "SHA256SUMS")
write_tar_and_sums(os.path.join(fixtures, "rel-gnu"), f"{stem_alt}.tar.gz", lambda tf: build_bin(tf, stem_alt, "0.28.0+gg.gnu"), "SHA256SUMS")
write_tar_and_sums(os.path.join(fixtures, "rel-star-crlf"), f"{stem_host}.tar.gz", lambda tf: build_bin(tf, stem_host, "0.28.0+gg.starcrlf"), "star-crlf")
write_tar_and_sums(
    os.path.join(fixtures, "rel-bad-wrap-exit"),
    f"{stem_host}.tar.gz",
    lambda tf: build_bundle(tf, stem_host, b"console.log('trail 0.28.0+gg.badwrap');\nif (process.argv[1].includes('bad-wrap-app')) process.exit(1);\n"),
    "SHA256SUMS",
)
write_tar_and_sums(
    os.path.join(fixtures, "rel-empty-wrap-ver"),
    f"{stem_host}.tar.gz",
    lambda tf: build_bundle(tf, stem_host, b"if (!process.argv[1].includes('empty-wrap-app')) console.log('trail 0.28.0+gg.empty');\n"),
    "SHA256SUMS",
)
write_tar_and_sums(
    os.path.join(fixtures, "rel-bad-graft-staged"),
    f"{stem_host}.tar.gz",
    lambda tf: build_bundle(tf, stem_host, None, b"process.exit(1);\n"),
    "SHA256SUMS",
)
write_tar_and_sums(
    os.path.join(fixtures, "rel-bad-graft-wrap"),
    f"{stem_host}.tar.gz",
    lambda tf: build_bundle(tf, stem_host, None, b"console.log('graft 0.28.0+gg.badwrap');\nif (process.argv[1].includes('bad-graft-wrap-app')) process.exit(1);\n"),
    "SHA256SUMS",
)
write_tar_and_sums(os.path.join(fixtures, "rel-bad-smoke"), f"{stem_host}.tar.gz", lambda tf: build_bad_smoke(tf, stem_host), "SHA256SUMS")
write_tar_and_sums(os.path.join(fixtures, "rel-bad-sum"), f"{stem_host}.tar.gz", lambda tf: build_bin(tf, stem_host), "SHA256SUMS", override_sum="0" * 64)
write_tar_and_sums(os.path.join(fixtures, "rel-dup-sum"), f"{stem_host}.tar.gz", lambda tf: build_bin(tf, stem_host), "dup")
write_tar_and_sums(os.path.join(fixtures, "rel-invalid-hex"), f"{stem_host}.tar.gz", lambda tf: build_bin(tf, stem_host), "SHA256SUMS", override_sum="not-hex")

bad_tar_asset = f"{stem_host}.tar.gz"
bad_tar_path = os.path.join(fixtures, "rel-bad-tar", bad_tar_asset)
with open(os.path.join(fixtures, "rel-bin", bad_tar_asset), "rb") as src_fh:
    trunc_bytes = src_fh.read(32)
with open(bad_tar_path, "wb") as dst_fh:
    dst_fh.write(trunc_bytes)
with open(os.path.join(fixtures, "rel-bad-tar", "SHA256SUMS"), "w") as sf:
    sf.write(f"{hashlib.sha256(trunc_bytes).hexdigest()}  {bad_tar_asset}\n")

with open(os.path.join(fixtures, "rel-other", "SHA256SUMS"), "w") as sf:
    sf.write(f"{'0'*64}  grievousgreps-other-target.tar.gz\n")

# Traversal, symlink & hardlink fixtures WITH valid checksums so tar checks must catch them.
def build_entry(entry_name, linkname=None, entry_type=tarfile.SYMTYPE):
    def fn(tf):
        if entry_type == tarfile.LNKTYPE and linkname is not None:
            add_dir(tf, stem_host)
            add_bytes(tf, linkname, b"target", 0o755)
        ti = tarfile.TarInfo(name=entry_name)
        if linkname is not None:
            ti.type = entry_type
            ti.linkname = linkname
            tf.addfile(ti)
        else:
            data = b"pwned"
            ti.size = len(data)
            tf.addfile(ti, io.BytesIO(data))
    return fn

write_tar_and_sums(os.path.join(fixtures, "rel-trav"), f"{stem_host}.tar.gz", build_entry("../evil"), "SHA256SUMS")
write_tar_and_sums(os.path.join(fixtures, "rel-abs"), f"{stem_host}.tar.gz", build_entry("/tmp/evil_abs"), "SHA256SUMS")
write_tar_and_sums(os.path.join(fixtures, "rel-mid"), f"{stem_host}.tar.gz", build_entry("grievousgreps/../../../evil"), "SHA256SUMS")
write_tar_and_sums(os.path.join(fixtures, "rel-sym"), f"{stem_host}.tar.gz", build_entry(f"{stem_host}/trail", "/etc/passwd"), "SHA256SUMS")
write_tar_and_sums(os.path.join(fixtures, "rel-lnk"), f"{stem_host}.tar.gz", build_entry(f"{stem_host}/trail", f"{stem_host}/graft", tarfile.LNKTYPE), "SHA256SUMS")
PY

DOWNGRADE_HIT="$TMPDIR_TEST/downgrade.hit"
PORT_FILE="$TMPDIR_TEST/server.port"
python3 - "$FIXTURES" "$PORT_FILE" "$HOST_TARGET" "$DOWNGRADE_HIT" <<'PY' &
import http.server, json, os, socketserver, sys

root, port_file, host_target, downgrade_hit = sys.argv[1:5]

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def handle_req(self, send_body):
        p = self.path.lstrip("/")
        if p.startswith("downgrade-hit/"):
            with open(downgrade_hit, "w") as df:
                df.write("hit\n")
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if p == "gh-empty/releases/latest":
            self.send_response(302)
            self.send_header("Location", "https://github.com/yungSNAT/GrievousGreps/releases")
            self.end_headers()
            return
        if p == "gh-tag/releases/latest":
            self.send_response(302)
            self.send_header("Location", "https://github.com/yungSNAT/GrievousGreps/releases/tag/v0.28.0")
            self.end_headers()
            return
        if p in ("gh-api-tag/releases/latest", "gh-api-404/releases/latest"):
            self.send_response(302)
            self.send_header("Location", "https://github.com/yungSNAT/GrievousGreps/releases/non-tag")
            self.end_headers()
            return
        if p == "gh-api-tag/api/repos/yungSNAT/GrievousGreps/releases/latest":
            body = json.dumps({"tag_name": "v0.28.0"}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if send_body:
                self.wfile.write(body)
            return
        if p == "gh-api-404/api/repos/yungSNAT/GrievousGreps/releases/latest":
            body = b'{"message":"Not Found"}'
            self.send_response(404)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if send_body:
                self.wfile.write(body)
            return
        if p.startswith(("gh-tag/releases/download/v0.28.0/", "gh-api-tag/releases/download/v0.28.0/")):
            rel = p.split("releases/download/v0.28.0/", 1)[1]
            fpath = os.path.join(root, "rel-bin", rel)
        else:
            fpath = os.path.join(root, p)
        if not os.path.isfile(fpath):
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        with open(fpath, "rb") as fh:
            body = fh.read()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if send_body:
            self.wfile.write(body)

    def do_HEAD(self):
        self.handle_req(False)

    def do_GET(self):
        self.handle_req(True)

with socketserver.TCPServer(("127.0.0.1", 0), Handler) as httpd:
    with open(port_file, "w") as pf:
        pf.write(str(httpd.server_address[1]))
    httpd.serve_forever()
PY
SERVER_PID=$!

i=0
while [ ! -s "$PORT_FILE" ] && [ "$i" -lt 50 ]; do
	sleep 0.1
	i=$((i + 1))
done
[ -s "$PORT_FILE" ] || {
	echo "FAIL: offline HTTP test server did not start" >&2
	exit 1
}
PORT=$(cat "$PORT_FILE")

TLS_CERT="$TMPDIR_TEST/tls-cert.crt"
TLS_SECRET="$TMPDIR_TEST/tls-secret.crt"
TLS_CNF="$TMPDIR_TEST/tls.cnf"
TLS_PORT_FILE="$TMPDIR_TEST/tls.port"
TLS_PORT=""
if command -v openssl >/dev/null 2>&1; then
	cat >"$TLS_CNF" <<'CNF'
[req]
distinguished_name = dn
x509_extensions = v3
prompt = no
[dn]
CN = 127.0.0.1
[v3]
subjectAltName = IP:127.0.0.1
CNF
	openssl req -x509 -newkey rsa:2048 -nodes -keyout "$TLS_SECRET" -out "$TLS_CERT" -days 1 -config "$TLS_CNF" >/dev/null 2>&1
	python3 - "$FIXTURES" "$TLS_PORT_FILE" "$TLS_CERT" "$TLS_SECRET" "$PORT" <<'PY' &
import gzip, http.server, os, socketserver, ssl, subprocess, sys, urllib.parse

root, port_file, cert_path, key_path, http_port = sys.argv[1:6]

class TlsHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def git_env(self):
        env = os.environ.copy()
        proto = self.headers.get("Git-Protocol")
        if proto:
            env["GIT_PROTOCOL"] = proto
        return env

    def handle_req(self, send_body):
        parsed = urllib.parse.urlsplit(self.path)
        p = parsed.path.lstrip("/")
        if p.startswith("downgrade/"):
            rel = p[len("downgrade/"):]
            self.send_response(302)
            self.send_header("Location", f"http://127.0.0.1:{http_port}/downgrade-hit/{rel}")
            self.end_headers()
            return
        if p.startswith("git-downgrade.git/"):
            self.send_response(302)
            self.send_header("Location", f"http://127.0.0.1:{http_port}/downgrade-hit/git-info-refs")
            self.end_headers()
            return
        if p == "src-origin.git/info/refs" and parsed.query == "service=git-upload-pack":
            repo_dir = os.path.join(root, "src-origin.git")
            res = subprocess.run(
                ["git", "upload-pack", "--stateless-rpc", "--advertise-refs", repo_dir],
                capture_output=True,
                env=self.git_env(),
                check=True,
            )
            body = b"001e# service=git-upload-pack\n0000" + res.stdout
            self.send_response(200)
            self.send_header("Content-Type", "application/x-git-upload-pack-advertisement")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if send_body:
                self.wfile.write(body)
            return
        fpath = os.path.join(root, p)
        if not os.path.isfile(fpath):
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        with open(fpath, "rb") as fh:
            body = fh.read()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if send_body:
            self.wfile.write(body)

    def do_HEAD(self):
        self.handle_req(False)

    def do_GET(self):
        self.handle_req(True)

    def do_POST(self):
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path != "/src-origin.git/git-upload-pack":
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        n = int(self.headers.get("Content-Length", "0"))
        req_body = self.rfile.read(n)
        if self.headers.get("Content-Encoding", "").lower() == "gzip":
            req_body = gzip.decompress(req_body)
        repo_dir = os.path.join(root, "src-origin.git")
        res = subprocess.run(
            ["git", "upload-pack", "--stateless-rpc", repo_dir],
            input=req_body,
            capture_output=True,
            env=self.git_env(),
            check=True,
        )
        self.send_response(200)
        self.send_header("Content-Type", "application/x-git-upload-pack-result")
        self.send_header("Content-Length", str(len(res.stdout)))
        self.end_headers()
        self.wfile.write(res.stdout)

class QuietTLSServer(socketserver.TCPServer):
    def handle_error(self, request, client_address):
        pass

ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(cert_path, key_path)
with QuietTLSServer(("127.0.0.1", 0), TlsHandler) as httpd:
    httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
    with open(port_file, "w") as pf:
        pf.write(str(httpd.server_address[1]))
    httpd.serve_forever()
PY
	TLS_PID=$!
	j=0
	while [ ! -s "$TLS_PORT_FILE" ] && [ "$j" -lt 50 ]; do
		sleep 0.1
		j=$((j + 1))
	done
	[ -s "$TLS_PORT_FILE" ] || {
		echo "FAIL: offline TLS test server did not start" >&2
		exit 1
	}
	TLS_PORT=$(cat "$TLS_PORT_FILE")
fi

SHIM_BASE="$TMPDIR_TEST/shims"
mkdir -p "$SHIM_BASE"

make_curl_shim() {
	shim_dir="$1"
	gh_mode="$2"
	mkdir -p "$shim_dir"
	cat >"$shim_dir/curl" <<EOF
#!/bin/sh
skip_next=0
gh_prefix="http://127.0.0.1:${PORT}/gh-${gh_mode}"
mock_prefix="http://127.0.0.1:${PORT}"
count=\$#
for a in "\$@"; do
	if [ "\$skip_next" -eq 1 ]; then
		skip_next=0
		continue
	fi
	case "\$a" in
	--proto | --proto-redir)
		skip_next=1
		continue
		;;
	--tlsv1.2)
		continue
		;;
	https://mock.gg.invalid/*)
		a="\${mock_prefix}/\${a#https://mock.gg.invalid/}"
		;;
	https://github.com/yungSNAT/GrievousGreps/*)
		a="\${gh_prefix}/\${a#https://github.com/yungSNAT/GrievousGreps/}"
		;;
	https://api.github.com/*)
		a="\${gh_prefix}/api/\${a#https://api.github.com/}"
		;;
	https://*)
		printf 'curl shim blocked unexpected external URL: %s\n' "\$a" >&2
		exit 77
		;;
	esac
	set -- "\$@" "\$a"
done
shift "\$count"
exec "$REAL_CURL" "\$@"
EOF
	chmod 755 "$shim_dir/curl"
}

CURL_TAG_SHIM="$SHIM_BASE/curl-tag"
make_curl_shim "$CURL_TAG_SHIM" "tag"

echo "==> Release install tests"

BIN_DIR="$TMPDIR_TEST/out-bin"
if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home1" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" GG_INSTALL_DIR="$BIN_DIR" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	[ "$("$BIN_DIR/trail" --version)" = "trail 0.28.0+gg.release" ] &&
	[ "$("$BIN_DIR/graft" --version)" = "graft 0.28.0+gg.release" ] &&
	[ "$("$BIN_DIR/gg-index" --version)" = "gg-index 0.1.0" ]; then
	pass "standalone binary release + SHA256SUMS + companion gg-index verified and installed"
else
	fail "standalone binary release install failed"
fi

# Reinstall over existing binaries cleanly
if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home1" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" GG_INSTALL_DIR="$BIN_DIR" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1; then
	pass "re-installing over existing binaries succeeded"
else
	fail "re-installing over existing binaries failed"
fi

# Bundle tarball + per-asset .sha256 + path with spaces
BUNDLE_BIN="$TMPDIR_TEST/out bundle bin"
BUNDLE_APP="$TMPDIR_TEST/app dir with spaces/grievousgreps"
if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home2" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$BUNDLE_BIN" GG_APP_DIR="$BUNDLE_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	[ "$("$BUNDLE_BIN/trail" --version)" = "trail 0.28.0+gg.bundle" ] &&
	[ "$("$BUNDLE_BIN/graft" --version)" = "graft 0.28.0+gg.bundle" ]; then
	pass "Node bundle release + per-asset .sha256 + spaced paths verified and installed"
else
	fail "Node bundle release install failed"
fi

# A bundle's gg-* binary must report trail's version; a stale one is refused and the previous install still runs
NATIVE_BIN="$TMPDIR_TEST/native-bin"
NATIVE_APP="$TMPDIR_TEST/native-app"
if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-native" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-native" \
	GG_INSTALL_DIR="$NATIVE_BIN" GG_APP_DIR="$NATIVE_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	[ "$("$NATIVE_APP/bin/gg-docs" --version)" = "gg-docs trail 0.28.0+gg.bundle" ]; then
	pass "bundle gg-docs reporting trail's version is installed with it"
else
	fail "bundle with a matching gg-docs failed to install"
fi
if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-native" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-native-stale" \
	GG_INSTALL_DIR="$NATIVE_BIN" GG_APP_DIR="$NATIVE_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/native-stale.err"; then
	fail "bundle with a stale gg-docs installed"
elif grep -q 'packaged gg-docs does not report version trail 0.28.0+gg.new; nothing was installed' "$TMPDIR_TEST/native-stale.err" &&
	[ "$("$NATIVE_BIN/trail" --version)" = "trail 0.28.0+gg.bundle" ] &&
	[ "$("$NATIVE_APP/bin/gg-docs" --version)" = "gg-docs trail 0.28.0+gg.bundle" ]; then
	pass "bundle with a stale gg-docs refused; the previous install and its gg-docs still run"
else
	fail "stale gg-docs: wrong error or previous install changed: $(cat "$TMPDIR_TEST/native-stale.err")"
fi
if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-native" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-no-native" \
	GG_INSTALL_DIR="$NATIVE_BIN" GG_APP_DIR="$NATIVE_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/no-native.err"; then
	fail "bundle without bin/gg-docs installed"
elif grep -q "packaged bundle lacks bin/gg-docs, which 'trail docs' needs; nothing was installed" "$TMPDIR_TEST/no-native.err" &&
	[ "$("$NATIVE_BIN/trail" --version)" = "trail 0.28.0+gg.bundle" ] &&
	[ "$("$NATIVE_APP/bin/gg-docs" --version)" = "gg-docs trail 0.28.0+gg.bundle" ]; then
	pass "bundle without bin/gg-docs refused; the previous install and its gg-docs still run"
else
	fail "missing gg-docs: wrong error or previous install changed: $(cat "$TMPDIR_TEST/no-native.err")"
fi

# An archive's owner, set-id and write bits never reach the install; its file times do (trail --version needs them)
perm_case() {
	perm_root="$1"
	perm_uid="$2"
	shift 2
	if (umask 000 && "$@" env PATH="$CURL_TAG_SHIM:$PATH" HOME="$perm_root/home" TMPDIR="$perm_root" \
		GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-perm" GG_INSTALL_DIR="$perm_root/bin" GG_APP_DIR="$perm_root/app" \
		"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$perm_root.err") &&
		[ "$("$perm_root/app/bin/gg-docs" --version)" = "gg-docs trail 0.28.0+gg.bundle" ] &&
		[ -z "$(find "$perm_root/app" ! -user "$perm_uid" -print)" ] &&
		[ -z "$(find "$perm_root/app" \( -perm -0020 -o -perm -0002 -o -perm -4000 -o -perm -2000 \) -print)" ] &&
		python3 -c 'import os, sys; d = sys.argv[1]; sys.exit(not (os.stat(d + "/cli.js").st_mtime == 1000000000 and os.stat(d + "/build-commit.txt").st_mtime == 1000000100))' "$perm_root/app/dist"; then
		return 0
	fi
	cat "$perm_root.err" >&2
	return 1
}
mkdir -p "$TMPDIR_TEST/perm-user"
if perm_case "$TMPDIR_TEST/perm-user" "$(id -u)"; then
	pass "archive owner, write bits and set-id never reach the install; file times do"
else
	fail "archive owner, write bits, set-id or file times wrong after install"
fi
# tar restores an archive's owner only as root, so CI also runs this install with sudo (GG_TEST_SUDO=1).
if [ "${GG_TEST_SUDO:-}" = "1" ]; then
	mkdir -p "$TMPDIR_TEST/perm-root"
	if perm_case "$TMPDIR_TEST/perm-root" 0 sudo -n; then
		pass "as root, the archive's foreign owner never reaches the install"
	else
		fail "as root, the install kept the archive's owner or unsafe modes"
	fi
	sudo -n rm -rf -- "$TMPDIR_TEST/perm-root"
fi

# Release lookup via GitHub 302 Location -> tag v0.28.0
TAG_BIN="$TMPDIR_TEST/out-tag"
if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-tag" GG_INSTALL_DIR="$TAG_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	[ "$("$TAG_BIN/trail" --version)" = "trail 0.28.0+gg.release" ]; then
	pass "resolved latest release tag from GitHub Location redirect"
else
	fail "failed to resolve latest release tag from GitHub redirect"
fi

# Release lookup via mocked api.github.com JSON (HTTP 200)
CURL_API_TAG_SHIM="$SHIM_BASE/curl-api-tag"
make_curl_shim "$CURL_API_TAG_SHIM" "api-tag"
API_TAG_BIN="$TMPDIR_TEST/out-api-tag"
if PATH="$CURL_API_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-api-tag" GG_INSTALL_DIR="$API_TAG_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
	[ "$("$API_TAG_BIN/trail" --version)" = "trail 0.28.0+gg.release" ] &&
	[ "$("$API_TAG_BIN/graft" --version)" = "graft 0.28.0+gg.release" ]; then
	pass "resolved latest release tag from offline api.github.com 200 JSON"
else
	fail "failed to resolve latest release tag from api.github.com mock"
fi

if [ "$HOST_OS" = "linux" ]; then
	GNU_BIN="$TMPDIR_TEST/out-gnu"
	if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-gnu" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-gnu" GG_INSTALL_DIR="$GNU_BIN" \
		"$REAL_SH" "$INSTALL_SH" >/dev/null 2>&1 &&
		[ "$("$GNU_BIN/trail" --version)" = "trail 0.28.0+gg.gnu" ]; then
		pass "Linux fallback target (-gnu when -musl absent) installed"
	else
		fail "Linux fallback target install failed"
	fi
fi

# *./asset binary-mode CRLF checksum entry + trailing-slash --dir
STAR_BIN="$TMPDIR_TEST/out-star-crlf"
if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-star" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-star-crlf" \
	"$REAL_SH" "$INSTALL_SH" --dir "${STAR_BIN}//" >/dev/null 2>&1 &&
	[ "$("$STAR_BIN/trail" --version)" = "trail 0.28.0+gg.starcrlf" ]; then
	pass "*./asset CRLF checksum entry and trailing-slash --dir verified"
else
	fail "*./asset CRLF checksum or trailing-slash --dir install failed"
fi

# Relative GG_INSTALL_DIR / GG_APP_DIR resolved up front and runnable from /
REL_WORK="$TMPDIR_TEST/rel-work"
mkdir -p "$REL_WORK"
if (
	cd "$REL_WORK"
	PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-rel" \
		GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
		GG_INSTALL_DIR="./rel-bin" GG_APP_DIR="./rel-app" \
		"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/rel.err"
) && (
	cd /
	[ "$("$REL_WORK/rel-bin/trail" --version)" = "trail 0.28.0+gg.bundle" ] &&
		[ "$("$REL_WORK/rel-bin/graft" --version)" = "graft 0.28.0+gg.bundle" ]
); then
	pass "relative GG_INSTALL_DIR and GG_APP_DIR resolve to physical paths and run from /"
else
	fail "relative GG_INSTALL_DIR/GG_APP_DIR test failed: $(cat "$TMPDIR_TEST/rel.err")"
fi

# S6 positive: a/link/../app installs physically into b/app (not a/app)
S6_POS="$TMPDIR_TEST/s6-pos"
mkdir -p "$S6_POS/a" "$S6_POS/b/sub"
ln -s "$S6_POS/b/sub" "$S6_POS/a/link"
if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s6pos" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S6_POS/a/bin" GG_APP_DIR="$S6_POS/a/link/../app" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s6-pos.err" &&
	[ -f "$S6_POS/b/app/dist/bin/trail.js" ] && [ ! -e "$S6_POS/a/app" ] &&
	[ "$("$S6_POS/a/bin/trail" --version)" = "trail 0.28.0+gg.bundle" ]; then
	pass "S6 symlink a/link/../app installs physically into b/app via cd -P"
else
	fail "S6 positive symlink physical install failed: $(cat "$TMPDIR_TEST/s6-pos.err")"
fi

echo "==> Refusal & security tests (must install nothing)"

if [ -n "$TLS_PORT" ]; then
	CURLRC_HOME="$TMPDIR_TEST/home-curlrc"
	mkdir -p "$CURLRC_HOME"
	printf 'insecure\n' >"$CURLRC_HOME/.curlrc"

	if (unset CURL_CA_BUNDLE SSL_CERT_FILE SSL_CERT_DIR && HOME="$CURLRC_HOME" \
		GG_DOWNLOAD_URL="https://127.0.0.1:${TLS_PORT}/rel-bin" GG_INSTALL_DIR="$TMPDIR_TEST/tls-untrusted" \
		"$REAL_SH" "$INSTALL_SH" --release-only >/dev/null 2>"$TMPDIR_TEST/tls-untrusted.err"); then
		fail "untrusted TLS server accepted via .curlrc insecure"
	elif [ ! -e "$TMPDIR_TEST/tls-untrusted" ]; then
		pass "curl -q ignores .curlrc insecure and rejects untrusted TLS"
	else
		fail "untrusted TLS test touched target dir"
	fi

	if HOME="$CURLRC_HOME" CURL_CA_BUNDLE="$TLS_CERT" SSL_CERT_FILE="$TLS_CERT" \
		GG_DOWNLOAD_URL="https://127.0.0.1:${TLS_PORT}/rel-bin" GG_INSTALL_DIR="$TMPDIR_TEST/tls-trusted" \
		"$REAL_SH" "$INSTALL_SH" --release-only >/dev/null 2>"$TMPDIR_TEST/tls-trusted.err" &&
		[ "$("$TMPDIR_TEST/tls-trusted/trail" --version)" = "trail 0.28.0+gg.release" ]; then
		pass "trusted-TLS curl control installs cleanly over HTTPS"
	else
		fail "trusted-TLS curl control failed: $(cat "$TMPDIR_TEST/tls-trusted.err")"
	fi

	rm -f "$DOWNGRADE_HIT"
	if HOME="$CURLRC_HOME" CURL_CA_BUNDLE="$TLS_CERT" SSL_CERT_FILE="$TLS_CERT" \
		GG_DOWNLOAD_URL="https://127.0.0.1:${TLS_PORT}/downgrade" GG_INSTALL_DIR="$TMPDIR_TEST/tls-downgrade" \
		"$REAL_SH" "$INSTALL_SH" --release-only >/dev/null 2>"$TMPDIR_TEST/tls-downgrade.err"; then
		fail "HTTPS-to-HTTP redirect accepted despite .curlrc insecure and --proto-redir"
	elif [ ! -e "$DOWNGRADE_HIT" ] && [ ! -e "$TMPDIR_TEST/tls-downgrade" ]; then
		pass "curl -q rejects HTTPS-to-HTTP redirect without hitting HTTP target"
	else
		fail "HTTPS-to-HTTP downgrade reached HTTP target or wrote dir"
	fi
fi

expect_refusal() {
	label="$1"
	subpath="$2"
	needle="$3"
	target_dir="$TMPDIR_TEST/refuse-$subpath"
	err_file="$TMPDIR_TEST/refuse-$subpath.err"
	if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-ref" GG_DOWNLOAD_URL="https://mock.gg.invalid/$subpath" \
		GG_INSTALL_DIR="$target_dir" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$err_file"; then
		fail "$label: succeeded unexpectedly"
	elif grep -q "$needle" "$err_file" && [ ! -e "$target_dir" ]; then
		pass "$label"
	else
		fail "$label: wrong error or target modified: $(cat "$err_file")"
	fi
}

expect_refusal "checksum mismatch refused" "rel-bad-sum" "checksum mismatch"
expect_refusal "duplicate checksum entries refused" "rel-dup-sum" "duplicate checksum entries"
expect_refusal "non-64-hex checksum refused" "rel-invalid-hex" "no matching release checksum"
expect_refusal "missing checksum manifest refused" "missing-dir" "no matching release checksum"
expect_refusal "truncated archive fails tar inspection explicitly" "rel-bad-tar" "failed to inspect archive"
expect_refusal "path traversal ../ rejected before extraction" "rel-trav" "unsafe paths"
expect_refusal "absolute path /tmp rejected before extraction" "rel-abs" "unsafe paths"
expect_refusal "middle path traversal rejected before extraction" "rel-mid" "unsafe paths"
expect_refusal "symlink tar entry rejected before extraction" "rel-sym" "unsupported entry type"
expect_refusal "hardlink tar entry rejected before extraction" "rel-lnk" "unsupported entry type"
expect_refusal "setuid tar entry rejected before extraction" "rel-suid" "setuid, setgid or sticky"
expect_refusal "setgid tar entry rejected before extraction" "rel-sgid" "setuid, setgid or sticky"
expect_refusal "sticky directory tar entry rejected before extraction" "rel-sticky" "setuid, setgid or sticky"
expect_refusal "failing extracted binary smoke check refused" "rel-bad-smoke" "cannot run on this system"
expect_refusal "failing staged graft.js smoke check refused before install" "rel-bad-graft-staged" "packaged graft failed --version smoke check"

if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-wrap-fail" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bad-wrap-exit" \
	GG_INSTALL_DIR="$TMPDIR_TEST/bad-wrap-bin" GG_APP_DIR="$TMPDIR_TEST/bad-wrap-app" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/bad-wrap.err"; then
	fail "failing installed trail wrapper --version succeeded unexpectedly"
elif grep -q 'failed verification' "$TMPDIR_TEST/bad-wrap.err" &&
	[ ! -e "$TMPDIR_TEST/bad-wrap-bin/trail" ] && [ ! -e "$TMPDIR_TEST/bad-wrap-bin/graft" ] &&
	[ ! -e "$TMPDIR_TEST/bad-wrap-app" ]; then
	pass "installed trail --version non-zero exit detected and fresh files cleaned"
else
	fail "failing installed trail --version unexpected error or leftovers: $(cat "$TMPDIR_TEST/bad-wrap.err")"
fi

if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-wrap-empty" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-empty-wrap-ver" \
	GG_INSTALL_DIR="$TMPDIR_TEST/empty-wrap-bin" GG_APP_DIR="$TMPDIR_TEST/empty-wrap-app" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/empty-wrap.err"; then
	fail "empty installed trail --version output succeeded unexpectedly"
elif grep -q 'failed verification' "$TMPDIR_TEST/empty-wrap.err" &&
	[ ! -e "$TMPDIR_TEST/empty-wrap-bin/trail" ] && [ ! -e "$TMPDIR_TEST/empty-wrap-app" ]; then
	pass "empty installed trail --version output rejected and cleaned"
else
	fail "empty installed trail --version unexpected error: $(cat "$TMPDIR_TEST/empty-wrap.err")"
fi

# Seeded existing install must be fully restored if post-install verification fails (trail or graft)
SEED_BIN="$TMPDIR_TEST/seed-wrap-bin"
SEED_APP="$TMPDIR_TEST/seed-bad-wrap-app"
mkdir -p "$SEED_BIN" "$SEED_APP"
printf 'SEED_TRAIL\n' >"$SEED_BIN/trail"
printf 'SEED_GRAFT\n' >"$SEED_BIN/graft"
printf 'SEED_BUNDLE\n' >"$SEED_APP/marker"
chmod 755 "$SEED_BIN/trail" "$SEED_BIN/graft"
if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-seed-wrap" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bad-wrap-exit" \
	GG_INSTALL_DIR="$SEED_BIN" GG_APP_DIR="$SEED_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/seed-wrap.err"; then
	fail "seeded post-install trail failure succeeded unexpectedly"
elif grep -q 'failed verification' "$TMPDIR_TEST/seed-wrap.err" &&
	[ "$(cat "$SEED_BIN/trail")" = "SEED_TRAIL" ] && [ "$(cat "$SEED_BIN/graft")" = "SEED_GRAFT" ] &&
	[ "$(cat "$SEED_APP/marker")" = "SEED_BUNDLE" ] && [ ! -e "$SEED_APP/dist" ] &&
	[ ! -e "$SEED_BIN/.trail.old" ] && [ ! -e "$SEED_BIN/.grievousgreps-install.lock" ]; then
	pass "post-install trail verification failure restores seeded bundle and binaries"
else
	fail "seeded post-install trail rollback incomplete: $(cat "$TMPDIR_TEST/seed-wrap.err")"
fi

SEED_GBIN="$TMPDIR_TEST/seed-graft-bin"
SEED_GAPP="$TMPDIR_TEST/seed-bad-graft-wrap-app"
mkdir -p "$SEED_GBIN" "$SEED_GAPP"
printf 'SEED_TRAIL\n' >"$SEED_GBIN/trail"
printf 'SEED_GRAFT\n' >"$SEED_GBIN/graft"
printf 'SEED_BUNDLE\n' >"$SEED_GAPP/marker"
chmod 755 "$SEED_GBIN/trail" "$SEED_GBIN/graft"
if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-seed-gw" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bad-graft-wrap" \
	GG_INSTALL_DIR="$SEED_GBIN" GG_APP_DIR="$SEED_GAPP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/seed-gw.err"; then
	fail "seeded post-install graft failure succeeded unexpectedly"
elif grep -q 'failed verification' "$TMPDIR_TEST/seed-gw.err" &&
	[ "$(cat "$SEED_GBIN/trail")" = "SEED_TRAIL" ] && [ "$(cat "$SEED_GBIN/graft")" = "SEED_GRAFT" ] &&
	[ "$(cat "$SEED_GAPP/marker")" = "SEED_BUNDLE" ] && [ ! -e "$SEED_GAPP/dist" ] &&
	[ ! -e "$SEED_GBIN/.graft.old" ] && [ ! -e "$SEED_GBIN/.grievousgreps-install.lock" ]; then
	pass "post-install graft verification failure restores seeded bundle and binaries"
else
	fail "seeded post-install graft rollback incomplete: $(cat "$TMPDIR_TEST/seed-gw.err")"
fi

echo "==> Atomic rollback on partial move failure, signal & concurrent locking"

RB_BIN="$TMPDIR_TEST/rollback-bin"
mkdir -p "$RB_BIN"
printf 'OLD_TRAIL\n' >"$RB_BIN/trail"
printf 'OLD_GRAFT\n' >"$RB_BIN/graft"
chmod 755 "$RB_BIN/trail" "$RB_BIN/graft"

RB_HIT="$TMPDIR_TEST/rb.hit"
MV_FAIL_SHIM="$SHIM_BASE/mv-fail"
make_curl_shim "$MV_FAIL_SHIM" "tag"
cat >"$MV_FAIL_SHIM/mv" <<EOF
#!/bin/sh
case "\$*" in
*.graft.new*) : >"$RB_HIT"; exit 1 ;;
esac
exec "$REAL_MV" "\$@"
EOF
chmod 755 "$MV_FAIL_SHIM/mv"

if PATH="$MV_FAIL_SHIM:$PATH" HOME="$TMPDIR_TEST/home-rb" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" GG_INSTALL_DIR="$RB_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/rb.err"; then
	fail "atomic rollback test should have failed on graft move"
elif [ -f "$RB_HIT" ] && grep -q 'previous install restored' "$TMPDIR_TEST/rb.err" &&
	[ "$(cat "$RB_BIN/trail")" = "OLD_TRAIL" ] && [ "$(cat "$RB_BIN/graft")" = "OLD_GRAFT" ] &&
	[ ! -e "$RB_BIN/.trail.new" ] && [ ! -e "$RB_BIN/.trail.old" ]; then
	pass "mid-update failure restores previous binaries cleanly"
else
	fail "mid-update failure rollback incomplete: $(cat "$TMPDIR_TEST/rb.err")"
fi

TERM_HIT="$TMPDIR_TEST/term.hit"
MV_TERM_SHIM="$SHIM_BASE/mv-term"
make_curl_shim "$MV_TERM_SHIM" "tag"
cat >"$MV_TERM_SHIM/mv" <<EOF
#!/bin/sh
case "\$*" in
*.graft.new*) : >"$TERM_HIT"; kill -TERM "\$PPID"; sleep 1; exit 1 ;;
esac
exec "$REAL_MV" "\$@"
EOF
chmod 755 "$MV_TERM_SHIM/mv"

if PATH="$MV_TERM_SHIM:$PATH" HOME="$TMPDIR_TEST/home-term" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" GG_INSTALL_DIR="$RB_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/term.err"; then
	fail "signal-interrupted install should exit non-zero"
elif [ -f "$TERM_HIT" ] && [ "$(cat "$RB_BIN/trail")" = "OLD_TRAIL" ] && [ "$(cat "$RB_BIN/graft")" = "OLD_GRAFT" ] &&
	[ ! -e "$RB_BIN/.trail.new" ] && [ ! -e "$RB_BIN/.trail.old" ] &&
	[ ! -e "$RB_BIN/.grievousgreps-install.lock" ]; then
	pass "SIGTERM during replacement restores previous binaries and releases lock cleanly"
else
	fail "SIGTERM during replacement rollback incomplete: $(cat "$TMPDIR_TEST/term.err")"
fi

RB_STALE_BIN="$TMPDIR_TEST/rb-stale-bin"
mkdir -p "$RB_STALE_BIN"
printf 'OLD_TRAIL\n' >"$RB_STALE_BIN/trail"
printf 'STALE_GRAFT\n' >"$RB_STALE_BIN/.graft.old"
chmod 755 "$RB_STALE_BIN/trail"
rm -f "$RB_HIT"
if PATH="$MV_FAIL_SHIM:$PATH" HOME="$TMPDIR_TEST/home-stale" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" GG_INSTALL_DIR="$RB_STALE_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/stale.err"; then
	fail "stale-backup rollback test should have failed on graft move"
elif [ -f "$RB_HIT" ] && [ "$(cat "$RB_STALE_BIN/trail")" = "OLD_TRAIL" ] && [ ! -e "$RB_STALE_BIN/graft" ] &&
	[ ! -e "$RB_STALE_BIN/.graft.old" ] && [ ! -e "$RB_STALE_BIN/.trail.old" ]; then
	pass "pre-existing stale .old backup is cleared and never resurrected on absent binary rollback"
else
	fail "stale-backup rollback leaked or failed: $(cat "$TMPDIR_TEST/stale.err")"
fi

RB_BUNDLE_BIN="$TMPDIR_TEST/rb-bundle-bin"
RB_BUNDLE_APP="$TMPDIR_TEST/rb-bundle-app"
mkdir -p "$RB_BUNDLE_BIN" "$RB_BUNDLE_APP"
printf 'OLD_BUNDLE\n' >"$RB_BUNDLE_APP/marker"
printf 'OLD_BUNDLE_TRAIL\n' >"$RB_BUNDLE_BIN/trail"
printf 'OLD_BUNDLE_GRAFT\n' >"$RB_BUNDLE_BIN/graft"
chmod 755 "$RB_BUNDLE_BIN/trail" "$RB_BUNDLE_BIN/graft"
rm -f "$RB_HIT"
if PATH="$MV_FAIL_SHIM:$PATH" HOME="$TMPDIR_TEST/home-rb-bundle" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$RB_BUNDLE_BIN/" GG_APP_DIR="$RB_BUNDLE_APP//" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/rb-bundle.err"; then
	fail "bundle rollback test should have failed on graft move"
elif [ -f "$RB_HIT" ] && grep -q 'previous install restored' "$TMPDIR_TEST/rb-bundle.err" &&
	[ "$(cat "$RB_BUNDLE_APP/marker")" = "OLD_BUNDLE" ] && [ ! -e "$RB_BUNDLE_APP/dist" ] &&
	[ "$(cat "$RB_BUNDLE_BIN/trail")" = "OLD_BUNDLE_TRAIL" ] && [ "$(cat "$RB_BUNDLE_BIN/graft")" = "OLD_BUNDLE_GRAFT" ] &&
	[ -z "$(find "$TMPDIR_TEST" -maxdepth 1 \( -name 'rb-bundle-app.new.*' -o -name 'rb-bundle-app.old.*' \))" ]; then
	pass "bundle move failure with trailing-slash GG_APP_DIR restores previous bundle and wrappers"
else
	fail "bundle rollback with trailing-slash GG_APP_DIR incomplete: $(cat "$TMPDIR_TEST/rb-bundle.err")"
fi

APP_TERM_HIT="$TMPDIR_TEST/app-term.hit"
MV_APP_TERM_SHIM="$SHIM_BASE/mv-app-term"
make_curl_shim "$MV_APP_TERM_SHIM" "tag"
cat >"$MV_APP_TERM_SHIM/mv" <<EOF
#!/bin/sh
case "\$*" in
*rb-bundle-app.old.*)
	if [ ! -f "$APP_TERM_HIT" ]; then
		"$REAL_MV" "\$@"
		: >"$APP_TERM_HIT"
		kill -TERM "\$PPID"
		sleep 1
		exit 0
	fi
	;;
esac
exec "$REAL_MV" "\$@"
EOF
chmod 755 "$MV_APP_TERM_SHIM/mv"

if PATH="$MV_APP_TERM_SHIM:$PATH" HOME="$TMPDIR_TEST/home-app-term" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$RB_BUNDLE_BIN/" GG_APP_DIR="$RB_BUNDLE_APP/" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/app-term.err"; then
	fail "SIGTERM right after moving APP_DIR to OLD_APP should exit non-zero"
elif [ -f "$APP_TERM_HIT" ] && [ "$(cat "$RB_BUNDLE_APP/marker")" = "OLD_BUNDLE" ] &&
	[ "$(cat "$RB_BUNDLE_BIN/trail")" = "OLD_BUNDLE_TRAIL" ] && [ "$(cat "$RB_BUNDLE_BIN/graft")" = "OLD_BUNDLE_GRAFT" ] &&
	[ -z "$(find "$TMPDIR_TEST" -maxdepth 1 \( -name 'rb-bundle-app.new.*' -o -name 'rb-bundle-app.old.*' \))" ]; then
	pass "SIGTERM right after moving bundle backup restores previous bundle instead of deleting backup"
else
	fail "SIGTERM right after moving bundle backup lost or leaked state: $(cat "$TMPDIR_TEST/app-term.err")"
fi

# S10: mv completes APP_DIR -> OLD_APP rename, delivers SIGTERM and exits non-zero
S10_BIN="$TMPDIR_TEST/s10-bin"
S10_APP="$TMPDIR_TEST/s10-app"
mkdir -p "$S10_BIN" "$S10_APP"
printf 'S10_OLD_BUNDLE\n' >"$S10_APP/marker"
printf 'S10_OLD_TRAIL\n' >"$S10_BIN/trail"
printf 'S10_OLD_GRAFT\n' >"$S10_BIN/graft"
chmod 755 "$S10_BIN/trail" "$S10_BIN/graft"
S10_HIT="$TMPDIR_TEST/s10.hit"
MV_S10_SHIM="$SHIM_BASE/mv-s10"
make_curl_shim "$MV_S10_SHIM" "tag"
cat >"$MV_S10_SHIM/mv" <<EOF
#!/bin/sh
if [ "\${1:-}" = "-f" ] && [ "\${2:-}" = "--" ]; then
	case "\${4:-}" in
	*s10-app.old.*)
		if [ ! -f "$S10_HIT" ]; then
			"$REAL_MV" "\$@"
			: >"$S10_HIT"
			kill -TERM "\$PPID"
			sleep 1
			exit 1
		fi
		;;
	esac
fi
exec "$REAL_MV" "\$@"
EOF
chmod 755 "$MV_S10_SHIM/mv"

if PATH="$MV_S10_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s10" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S10_BIN" GG_APP_DIR="$S10_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s10.err"; then
	fail "S10 completed backup rename + SIGTERM + non-zero exit should exit non-zero"
elif [ -f "$S10_HIT" ] && [ "$(cat "$S10_APP/marker")" = "S10_OLD_BUNDLE" ] && [ ! -e "$S10_APP/dist" ] &&
	[ "$(cat "$S10_BIN/trail")" = "S10_OLD_TRAIL" ] && [ "$(cat "$S10_BIN/graft")" = "S10_OLD_GRAFT" ] &&
	[ ! -e "$S10_BIN/.grievousgreps-install.lock" ] && [ ! -e "$TMPDIR_TEST/.s10-app.grievousgreps-install.lock" ] &&
	[ -z "$(find "$TMPDIR_TEST" -maxdepth 1 \( -name 's10-app.new.*' -o -name 's10-app.old.*' \))" ]; then
	pass "S10 completed APP_DIR->OLD_APP rename + SIGTERM + non-zero exit restores original bundle cleanly"
else
	fail "S10 completed backup rename lost bundle or leaked state: $(cat "$TMPDIR_TEST/s10.err")"
fi

# S10b: fresh install mv completes STAGING_APP -> APP_DIR, delivers SIGTERM and exits non-zero
S10B_BIN="$TMPDIR_TEST/s10b-bin"
S10B_APP="$TMPDIR_TEST/s10b-app"
mkdir -p "$S10B_BIN"
S10B_HIT="$TMPDIR_TEST/s10b.hit"
MV_S10B_SHIM="$SHIM_BASE/mv-s10b"
make_curl_shim "$MV_S10B_SHIM" "tag"
cat >"$MV_S10B_SHIM/mv" <<EOF
#!/bin/sh
if [ "\${1:-}" = "-f" ] && [ "\${2:-}" = "--" ]; then
	case "\${3:-}" in
	*s10b-app.new.*)
		if [ ! -f "$S10B_HIT" ]; then
			"$REAL_MV" "\$@"
			: >"$S10B_HIT"
			kill -TERM "\$PPID"
			sleep 1
			exit 1
		fi
		;;
	esac
fi
exec "$REAL_MV" "\$@"
EOF
chmod 755 "$MV_S10B_SHIM/mv"

if PATH="$MV_S10B_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s10b" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S10B_BIN" GG_APP_DIR="$S10B_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s10b.err"; then
	fail "S10b fresh bundle move + SIGTERM + non-zero exit should exit non-zero"
elif [ -f "$S10B_HIT" ] && [ ! -e "$S10B_APP" ] && [ ! -e "$S10B_BIN/trail" ] &&
	[ ! -e "$S10B_BIN/.grievousgreps-install.lock" ] && [ ! -e "$TMPDIR_TEST/.s10b-app.grievousgreps-install.lock" ] &&
	[ -z "$(find "$TMPDIR_TEST" -maxdepth 1 \( -name 's10b-app.new.*' -o -name 's10b-app.old.*' \))" ]; then
	pass "S10b fresh bundle move + SIGTERM + non-zero exit cleans fresh bundle and locks"
else
	fail "S10b fresh bundle move + SIGTERM leaked state: $(cat "$TMPDIR_TEST/s10b.err")"
fi

# S3a: SIGTERM immediately after restore_app backup rename during rollback_install
S3_BIN="$TMPDIR_TEST/s3-bin"
S3_APP="$TMPDIR_TEST/s3-app"
mkdir -p "$S3_BIN" "$S3_APP"
printf 'S3_OLD_BUNDLE\n' >"$S3_APP/marker"
printf 'S3_OLD_TRAIL\n' >"$S3_BIN/trail"
printf 'S3_OLD_GRAFT\n' >"$S3_BIN/graft"
chmod 755 "$S3_BIN/trail" "$S3_BIN/graft"
S3_HIT="$TMPDIR_TEST/s3.hit"
MV_S3_SHIM="$SHIM_BASE/mv-s3"
make_curl_shim "$MV_S3_SHIM" "tag"
cat >"$MV_S3_SHIM/mv" <<EOF
#!/bin/sh
if [ "\${1:-}" = "-f" ] && [ "\${2:-}" = "--" ]; then
	case "\${3:-}" in
	*.graft.new) exit 1 ;;
	*s3-app.old.*)
		"$REAL_MV" "\$@"
		rc=\$?
		: >"$S3_HIT"
		kill -TERM "\$PPID"
		sleep 1
		exit "\$rc"
		;;
	esac
fi
exec "$REAL_MV" "\$@"
EOF
chmod 755 "$MV_S3_SHIM/mv"

if PATH="$MV_S3_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s3" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S3_BIN" GG_APP_DIR="$S3_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s3.err"; then
	fail "S3 SIGTERM after restore_app rename should exit non-zero"
elif [ -f "$S3_HIT" ] && [ "$(cat "$S3_APP/marker")" = "S3_OLD_BUNDLE" ] &&
	[ "$(cat "$S3_BIN/trail")" = "S3_OLD_TRAIL" ] && [ "$(cat "$S3_BIN/graft")" = "S3_OLD_GRAFT" ] &&
	[ ! -e "$S3_BIN/.trail.new" ] && [ ! -e "$S3_BIN/.trail.old" ] &&
	[ ! -e "$S3_BIN/.grievousgreps-install.lock" ] &&
	[ -z "$(find "$TMPDIR_TEST" -maxdepth 1 \( -name 's3-app.new.*' -o -name 's3-app.old.*' \))" ]; then
	pass "SIGTERM immediately after restore_app backup rename leaves restored bundle and wrappers intact"
else
	fail "SIGTERM after restore_app backup rename damaged restored state: $(cat "$TMPDIR_TEST/s3.err")"
fi

# S3b: SIGTERM immediately after restore_app backup rename inside cleanup (EXIT trap)
S3B_BIN="$TMPDIR_TEST/s3b-bin"
S3B_APP="$TMPDIR_TEST/s3b-bad-wrap-app"
mkdir -p "$S3B_BIN" "$S3B_APP"
printf 'S3B_OLD_BUNDLE\n' >"$S3B_APP/marker"
printf 'S3B_OLD_TRAIL\n' >"$S3B_BIN/trail"
printf 'S3B_OLD_GRAFT\n' >"$S3B_BIN/graft"
chmod 755 "$S3B_BIN/trail" "$S3B_BIN/graft"
S3B_HIT="$TMPDIR_TEST/s3b.hit"
MV_S3B_SHIM="$SHIM_BASE/mv-s3b"
make_curl_shim "$MV_S3B_SHIM" "tag"
cat >"$MV_S3B_SHIM/mv" <<EOF
#!/bin/sh
if [ "\${1:-}" = "-f" ] && [ "\${2:-}" = "--" ]; then
	case "\${3:-}" in
	*s3b-bad-wrap-app.old.*)
		"$REAL_MV" "\$@"
		rc=\$?
		: >"$S3B_HIT"
		kill -TERM "\$PPID"
		sleep 1
		exit "\$rc"
		;;
	esac
fi
exec "$REAL_MV" "\$@"
EOF
chmod 755 "$MV_S3B_SHIM/mv"

if PATH="$MV_S3B_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s3b" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bad-wrap-exit" \
	GG_INSTALL_DIR="$S3B_BIN" GG_APP_DIR="$S3B_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s3b.err"; then
	fail "S3b SIGTERM inside cleanup after restore_app rename should exit non-zero"
elif [ -f "$S3B_HIT" ] && [ "$(cat "$S3B_APP/marker")" = "S3B_OLD_BUNDLE" ] &&
	[ "$(cat "$S3B_BIN/trail")" = "S3B_OLD_TRAIL" ] && [ "$(cat "$S3B_BIN/graft")" = "S3B_OLD_GRAFT" ] &&
	[ ! -e "$S3B_BIN/.trail.new" ] && [ ! -e "$S3B_BIN/.trail.old" ] &&
	[ ! -e "$S3B_BIN/.grievousgreps-install.lock" ] &&
	[ -z "$(find "$TMPDIR_TEST" -maxdepth 1 \( -name 's3b-bad-wrap-app.new.*' -o -name 's3b-bad-wrap-app.old.*' \))" ]; then
	pass "SIGTERM inside EXIT cleanup after restore_app backup rename preserves restored bundle and wrappers"
else
	fail "SIGTERM inside EXIT cleanup after restore_app rename damaged state: $(cat "$TMPDIR_TEST/s3b.err")"
fi

# S4: SIGTERM injected from successful mkdir shim BEFORE returning leaves no residual lock
S4_BIN="$TMPDIR_TEST/s4-bin"
S4_APP="$TMPDIR_TEST/s4-app"
mkdir -p "$S4_BIN" "$S4_APP"
printf 'S4_OLD_BUNDLE\n' >"$S4_APP/marker"
printf 'S4_OLD_TRAIL\n' >"$S4_BIN/trail"
printf 'S4_OLD_GRAFT\n' >"$S4_BIN/graft"
chmod 755 "$S4_BIN/trail" "$S4_BIN/graft"
S4_HIT="$TMPDIR_TEST/s4.hit"
MKDIR_S4_SHIM="$SHIM_BASE/mkdir-s4"
make_curl_shim "$MKDIR_S4_SHIM" "tag"
cat >"$MKDIR_S4_SHIM/mkdir" <<EOF
#!/bin/sh
"$REAL_MKDIR" "\$@"
rc=\$?
case "\$*" in
*.grievousgreps-install.lock*)
	if [ "\$rc" -eq 0 ] && [ ! -f "$S4_HIT" ]; then
		: >"$S4_HIT"
		kill -TERM "\$PPID"
	fi
	;;
esac
exit "\$rc"
EOF
chmod 755 "$MKDIR_S4_SHIM/mkdir"

if PATH="$MKDIR_S4_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s4" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S4_BIN" GG_APP_DIR="$S4_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s4.err"; then
	fail "S4 SIGTERM during mkdir lock acquisition should exit non-zero"
elif [ -f "$S4_HIT" ] && [ ! -e "$S4_BIN/.grievousgreps-install.lock" ] &&
	[ ! -e "$TMPDIR_TEST/.s4-app.grievousgreps-install.lock" ] &&
	[ "$(cat "$S4_APP/marker")" = "S4_OLD_BUNDLE" ] &&
	PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s4-next" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S4_BIN" GG_APP_DIR="$S4_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s4-next.err" &&
	[ "$("$S4_BIN/trail" --version)" = "trail 0.28.0+gg.bundle" ]; then
	pass "SIGTERM inside mkdir lock window cleans lock cleanly and subsequent install succeeds"
else
	fail "SIGTERM inside mkdir lock window leaked lock or blocked next install: $(cat "$TMPDIR_TEST/s4.err" "$TMPDIR_TEST/s4-next.err" 2>/dev/null || true)"
fi

# S4b: SIGTERM inside second (app) lock mkdir window cleans both locks
S4B_BIN="$TMPDIR_TEST/s4b-bin"
S4B_APP="$TMPDIR_TEST/s4b-app"
mkdir -p "$S4B_BIN" "$S4B_APP"
S4B_HIT="$TMPDIR_TEST/s4b.hit"
MKDIR_S4B_SHIM="$SHIM_BASE/mkdir-s4b"
make_curl_shim "$MKDIR_S4B_SHIM" "tag"
cat >"$MKDIR_S4B_SHIM/mkdir" <<EOF
#!/bin/sh
"$REAL_MKDIR" "\$@"
rc=\$?
case "\$*" in
*.s4b-app.grievousgreps-install.lock*)
	if [ "\$rc" -eq 0 ] && [ ! -f "$S4B_HIT" ]; then
		: >"$S4B_HIT"
		kill -TERM "\$PPID"
	fi
	;;
esac
exit "\$rc"
EOF
chmod 755 "$MKDIR_S4B_SHIM/mkdir"

if PATH="$MKDIR_S4B_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s4b" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S4B_BIN" GG_APP_DIR="$S4B_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s4b.err"; then
	fail "S4b SIGTERM during app lock acquisition should exit non-zero"
elif [ -f "$S4B_HIT" ] && [ ! -e "$S4B_BIN/.grievousgreps-install.lock" ] &&
	[ ! -e "$TMPDIR_TEST/.s4b-app.grievousgreps-install.lock" ] &&
	PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s4b-next" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S4B_BIN" GG_APP_DIR="$S4B_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s4b-next.err" &&
	[ "$("$S4B_BIN/trail" --version)" = "trail 0.28.0+gg.bundle" ]; then
	pass "SIGTERM inside app mkdir lock window cleans both locks and subsequent install succeeds"
else
	fail "SIGTERM inside app mkdir lock window leaked locks: $(cat "$TMPDIR_TEST/s4b.err" "$TMPDIR_TEST/s4b-next.err" 2>/dev/null || true)"
fi

# S4c: foreground process-group SIGTERM during mkdir lock creation preserves child completion and cleans locks
S4C_BIN="$TMPDIR_TEST/s4c-bin"
S4C_APP="$TMPDIR_TEST/s4c-app"
mkdir -p "$S4C_BIN" "$S4C_APP"
printf 'S4C_OLD_BUNDLE\n' >"$S4C_APP/marker"
printf 'S4C_OLD_TRAIL\n' >"$S4C_BIN/trail"
printf 'S4C_OLD_GRAFT\n' >"$S4C_BIN/graft"
chmod 755 "$S4C_BIN/trail" "$S4C_BIN/graft"
S4C_HIT="$TMPDIR_TEST/s4c.hit"
S4C_SURVIVED="$TMPDIR_TEST/s4c.survived"
MKDIR_S4C_SHIM="$SHIM_BASE/mkdir-s4c"
make_curl_shim "$MKDIR_S4C_SHIM" "tag"
cat >"$MKDIR_S4C_SHIM/mkdir" <<EOF
#!/bin/sh
"$REAL_MKDIR" "\$@"
rc=\$?
case "\$*" in
*.grievousgreps-install.lock*)
	if [ "\$rc" -eq 0 ] && [ ! -f "$S4C_HIT" ]; then
		: >"$S4C_HIT"
		kill -TERM 0
		sleep 0.2
		: >"$S4C_SURVIVED"
	fi
	;;
esac
exit "\$rc"
EOF
chmod 755 "$MKDIR_S4C_SHIM/mkdir"

if PATH="$MKDIR_S4C_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s4c" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S4C_BIN" GG_APP_DIR="$S4C_APP" "$RUN_NEW_SESSION" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s4c.err"; then
	fail "S4c process-group SIGTERM during mkdir lock acquisition should exit non-zero"
elif [ -f "$S4C_HIT" ] && [ -f "$S4C_SURVIVED" ] &&
	[ ! -e "$S4C_BIN/.grievousgreps-install.lock" ] && [ ! -e "$TMPDIR_TEST/.s4c-app.grievousgreps-install.lock" ] &&
	[ "$(cat "$S4C_APP/marker")" = "S4C_OLD_BUNDLE" ] &&
	PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s4c-next" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S4C_BIN" GG_APP_DIR="$S4C_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s4c-next.err" &&
	[ "$("$S4C_BIN/trail" --version)" = "trail 0.28.0+gg.bundle" ]; then
	pass "S4c process-group SIGTERM during mkdir lock creation protects child, cleans locks and next install succeeds"
else
	fail "S4c process-group SIGTERM during mkdir leaked locks or blocked next install: $(cat "$TMPDIR_TEST/s4c.err" "$TMPDIR_TEST/s4c-next.err" 2>/dev/null || true)"
fi

# S4d: foreground process-group SIGINT before rm lock removal protects child and removes locks
S4D_BIN="$TMPDIR_TEST/s4d-bin"
S4D_APP="$TMPDIR_TEST/s4d-app"
mkdir -p "$S4D_BIN" "$S4D_APP"
S4D_HIT="$TMPDIR_TEST/s4d.hit"
RM_S4D_SHIM="$SHIM_BASE/rm-s4d"
make_curl_shim "$RM_S4D_SHIM" "tag"
cat >"$RM_S4D_SHIM/rm" <<EOF
#!/bin/sh
case "\$*" in
*.grievousgreps-install.lock* | */.gg-rel.*)
	if [ ! -f "$S4D_HIT" ]; then
		: >"$S4D_HIT"
		kill -INT 0
		sleep 0.2
	fi
	;;
esac
exec "$REAL_RM" "\$@"
EOF
chmod 755 "$RM_S4D_SHIM/rm"

if PATH="$RM_S4D_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s4d" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S4D_BIN" GG_APP_DIR="$S4D_APP" "$RUN_NEW_SESSION" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s4d.err"; then
	fail "S4d process-group SIGINT during release_locks rm should exit non-zero"
elif [ -f "$S4D_HIT" ] && [ ! -e "$S4D_BIN/.grievousgreps-install.lock" ] &&
	[ ! -e "$TMPDIR_TEST/.s4d-app.grievousgreps-install.lock" ] &&
	[ -z "$(find "$S4D_BIN" "$TMPDIR_TEST" -maxdepth 1 -name '.gg-rel.*')" ] &&
	PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s4d-next" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S4D_BIN" GG_APP_DIR="$S4D_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s4d-next.err" &&
	[ "$("$S4D_BIN/trail" --version)" = "trail 0.28.0+gg.bundle" ]; then
	pass "S4d process-group SIGINT before rm lock removal completes removal and next install succeeds"
else
	fail "S4d process-group SIGINT during rm leaked locks: $(cat "$TMPDIR_TEST/s4d.err" "$TMPDIR_TEST/s4d-next.err" 2>/dev/null || true)"
fi

# S5: Identical-content mode-0700 binary and symlink identity preserved on rollback
S5_BIN="$TMPDIR_TEST/s5-bin"
mkdir -p "$S5_BIN"
printf "#!/bin/sh\necho 'trail 0.28.0+gg.release'\n" >"$S5_BIN/trail"
printf 'S5_OLD_GRAFT\n' >"$S5_BIN/graft"
chmod 700 "$S5_BIN/trail"
chmod 755 "$S5_BIN/graft"
rm -f "$RB_HIT"
if PATH="$MV_FAIL_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s5" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
	GG_INSTALL_DIR="$S5_BIN" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s5.err"; then
	fail "S5 rollback test should have failed on graft move"
else
	s5_mode=$(python3 -c 'import os, stat, sys; print(oct(stat.S_IMODE(os.lstat(sys.argv[1]).st_mode)))' "$S5_BIN/trail")
	if [ -f "$RB_HIT" ] && [ "$s5_mode" = "0o700" ] && [ "$(cat "$S5_BIN/graft")" = "S5_OLD_GRAFT" ] &&
		[ ! -e "$S5_BIN/.trail.old" ] && [ ! -e "$S5_BIN/.trail.new" ]; then
		pass "identical-content mode-0700 binary retains mode 0700 after rollback"
	else
		fail "S5 mode-0700 rollback failed (mode=$s5_mode): $(cat "$TMPDIR_TEST/s5.err")"
	fi
fi

S5_SYM_BIN="$TMPDIR_TEST/s5-sym-bin"
S5_SYM_TARGET="$TMPDIR_TEST/s5-sym-target"
mkdir -p "$S5_SYM_BIN"
printf "#!/bin/sh\necho 'trail 0.28.0+gg.release'\n" >"$S5_SYM_TARGET"
chmod 755 "$S5_SYM_TARGET"
ln -s "$S5_SYM_TARGET" "$S5_SYM_BIN/trail"
printf 'S5_SYM_OLD_GRAFT\n' >"$S5_SYM_BIN/graft"
chmod 755 "$S5_SYM_BIN/graft"
rm -f "$RB_HIT"
if PATH="$MV_FAIL_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s5-sym" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
	GG_INSTALL_DIR="$S5_SYM_BIN" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s5-sym.err"; then
	fail "S5 symlink rollback test should have failed on graft move"
else
	s5_target=$(python3 -c 'import os, sys; print(os.readlink(sys.argv[1]) if os.path.islink(sys.argv[1]) else "")' "$S5_SYM_BIN/trail")
	if [ -f "$RB_HIT" ] && [ -L "$S5_SYM_BIN/trail" ] && [ "$s5_target" = "$S5_SYM_TARGET" ] &&
		[ "$(cat "$S5_SYM_BIN/graft")" = "S5_SYM_OLD_GRAFT" ]; then
		pass "symlinked target identity preserved on rollback"
	else
		fail "S5 symlink rollback failed (target=$s5_target): $(cat "$TMPDIR_TEST/s5-sym.err")"
	fi
fi

# Evidence Gap 3: foreground SIGHUP and SIGINT rollback tests (mv succeeds with 0; signal alone triggers rollback)
for fg_sig in HUP INT; do
	FG_BIN="$TMPDIR_TEST/fg-${fg_sig}-bin"
	FG_APP="$TMPDIR_TEST/fg-${fg_sig}-app"
	mkdir -p "$FG_BIN" "$FG_APP"
	printf 'FG_OLD_BUNDLE\n' >"$FG_APP/marker"
	printf 'FG_OLD_TRAIL\n' >"$FG_BIN/trail"
	printf 'FG_OLD_GRAFT\n' >"$FG_BIN/graft"
	chmod 755 "$FG_BIN/trail" "$FG_BIN/graft"
	FG_HIT="$TMPDIR_TEST/fg-${fg_sig}.hit"
	FG_SURVIVED="$TMPDIR_TEST/fg-${fg_sig}.survived"
	MV_FG_SHIM="$SHIM_BASE/mv-fg-${fg_sig}"
	make_curl_shim "$MV_FG_SHIM" "tag"
	cat >"$MV_FG_SHIM/mv" <<EOF
#!/bin/sh
case "\$*" in
*.graft.new*)
	if [ ! -f "$FG_HIT" ]; then
		"$REAL_MV" "\$@" || exit "\$?"
		: >"$FG_HIT"
		kill -${fg_sig} "\$PPID"
		sleep 1
		: >"$FG_SURVIVED"
		exit 0
	fi
	;;
esac
exec "$REAL_MV" "\$@"
EOF
	chmod 755 "$MV_FG_SHIM/mv"

	if PATH="$MV_FG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-fg-${fg_sig}" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
		GG_INSTALL_DIR="$FG_BIN" GG_APP_DIR="$FG_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/fg-${fg_sig}.err"; then
		fail "foreground SIG${fg_sig} during replacement should exit non-zero"
	elif [ -f "$FG_HIT" ] && [ -f "$FG_SURVIVED" ] && [ "$(cat "$FG_APP/marker")" = "FG_OLD_BUNDLE" ] &&
		[ "$(cat "$FG_BIN/trail")" = "FG_OLD_TRAIL" ] && [ "$(cat "$FG_BIN/graft")" = "FG_OLD_GRAFT" ] &&
		[ ! -e "$FG_BIN/.trail.new" ] && [ ! -e "$FG_BIN/.trail.old" ] &&
		[ ! -e "$FG_BIN/.grievousgreps-install.lock" ] &&
		[ ! -e "$TMPDIR_TEST/.fg-${fg_sig}-app.grievousgreps-install.lock" ] &&
		[ -z "$(find "$TMPDIR_TEST" -maxdepth 1 \( -name "fg-${fg_sig}-app.new.*" -o -name "fg-${fg_sig}-app.old.*" \))" ]; then
		pass "foreground SIG${fg_sig} after zero-exit mv triggers rollback and restores previous state"
	else
		fail "foreground SIG${fg_sig} rollback incomplete: $(cat "$TMPDIR_TEST/fg-${fg_sig}.err")"
	fi
done

# Foreground process-group SIGINT / SIGTERM rollback tests
for pg_sig in INT TERM; do
	PG_BIN="$TMPDIR_TEST/pg-${pg_sig}-bin"
	PG_APP="$TMPDIR_TEST/pg-${pg_sig}-app"
	mkdir -p "$PG_BIN" "$PG_APP"
	printf 'PG_OLD_BUNDLE\n' >"$PG_APP/marker"
	printf 'PG_OLD_TRAIL\n' >"$PG_BIN/trail"
	printf 'PG_OLD_GRAFT\n' >"$PG_BIN/graft"
	chmod 755 "$PG_BIN/trail" "$PG_BIN/graft"
	PG_HIT="$TMPDIR_TEST/pg-${pg_sig}.hit"
	PG_SURVIVED="$TMPDIR_TEST/pg-${pg_sig}.survived"
	MV_PG_SHIM="$SHIM_BASE/mv-pg-${pg_sig}"
	make_curl_shim "$MV_PG_SHIM" "tag"
	cat >"$MV_PG_SHIM/mv" <<EOF
#!/bin/sh
case "\$*" in
*.graft.new*)
	if [ ! -f "$PG_HIT" ]; then
		"$REAL_MV" "\$@" || exit "\$?"
		: >"$PG_HIT"
		kill -${pg_sig} 0
		sleep 1
		: >"$PG_SURVIVED"
		exit 0
	fi
	;;
esac
exec "$REAL_MV" "\$@"
EOF
	chmod 755 "$MV_PG_SHIM/mv"

	if PATH="$MV_PG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-pg-${pg_sig}" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
		GG_INSTALL_DIR="$PG_BIN" GG_APP_DIR="$PG_APP" "$RUN_NEW_SESSION" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/pg-${pg_sig}.err"; then
		fail "process-group SIG${pg_sig} during replacement should exit non-zero"
	elif [ -f "$PG_HIT" ] && [ -f "$PG_SURVIVED" ] && [ "$(cat "$PG_APP/marker")" = "PG_OLD_BUNDLE" ] &&
		[ "$(cat "$PG_BIN/trail")" = "PG_OLD_TRAIL" ] && [ "$(cat "$PG_BIN/graft")" = "PG_OLD_GRAFT" ] &&
		[ ! -e "$PG_BIN/.trail.new" ] && [ ! -e "$PG_BIN/.trail.old" ] &&
		[ ! -e "$PG_BIN/.grievousgreps-install.lock" ] &&
		[ ! -e "$TMPDIR_TEST/.pg-${pg_sig}-app.grievousgreps-install.lock" ] &&
		[ -z "$(find "$TMPDIR_TEST" -maxdepth 1 \( -name "pg-${pg_sig}-app.new.*" -o -name "pg-${pg_sig}-app.old.*" \))" ]; then
		pass "process-group SIG${pg_sig} after zero-exit mv restores previous bundle, wrappers and locks"
	else
		fail "process-group SIG${pg_sig} rollback incomplete: $(cat "$TMPDIR_TEST/pg-${pg_sig}.err")"
	fi
done

# S11: continuous executable availability at pre-swap and mid-swap barriers + untouched binary preservation
S11_BIN="$TMPDIR_TEST/s11-bin"
mkdir -p "$S11_BIN"
cat >"$S11_BIN/trail" <<'EOF'
#!/bin/sh
echo 'S11_OLD_TRAIL'
EOF
cat >"$S11_BIN/graft" <<'EOF'
#!/bin/sh
echo 'S11_OLD_GRAFT'
EOF
chmod 755 "$S11_BIN/trail" "$S11_BIN/graft"
S11_BARRIER_LOG="$TMPDIR_TEST/s11.barriers"
MV_S11_SHIM="$SHIM_BASE/mv-s11"
make_curl_shim "$MV_S11_SHIM" "tag"
cat >"$MV_S11_SHIM/mv" <<EOF
#!/bin/sh
case "\$*" in
*.trail.new*)
	if [ -e "$S11_BIN/trail" ] && [ -x "$S11_BIN/trail" ] &&
		[ -e "$S11_BIN/graft" ] && [ -x "$S11_BIN/graft" ] &&
		[ "\$("$S11_BIN/trail")" = "S11_OLD_TRAIL" ] &&
		[ "\$("$S11_BIN/graft")" = "S11_OLD_GRAFT" ]; then
		printf 'pre=ok\n' >>"$S11_BARRIER_LOG"
	else
		printf 'pre=fail\n' >>"$S11_BARRIER_LOG"
	fi
	;;
*.graft.new*)
	if [ -e "$S11_BIN/trail" ] && [ -x "$S11_BIN/trail" ] &&
		[ -e "$S11_BIN/graft" ] && [ -x "$S11_BIN/graft" ] &&
		[ "\$("$S11_BIN/graft")" = "S11_OLD_GRAFT" ]; then
		printf 'mid=ok\n' >>"$S11_BARRIER_LOG"
	else
		printf 'mid=fail\n' >>"$S11_BARRIER_LOG"
	fi
	;;
esac
exec "$REAL_MV" "\$@"
EOF
chmod 755 "$MV_S11_SHIM/mv"

if PATH="$MV_S11_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s11" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
	GG_INSTALL_DIR="$S11_BIN" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s11.err" &&
	[ "$(tr '\n' ',' <"$S11_BARRIER_LOG")" = "pre=ok,mid=ok," ] &&
	[ "$("$S11_BIN/trail" --version)" = "trail 0.28.0+gg.release" ] &&
	[ "$("$S11_BIN/graft" --version)" = "graft 0.28.0+gg.release" ]; then
	pass "S11 trail and graft remain continuously present and executable across pre-swap and mid-swap barriers"
else
	fail "S11 pre-swap availability barrier failed (log=$(cat "$S11_BARRIER_LOG" 2>/dev/null || true)): $(cat "$TMPDIR_TEST/s11.err")"
fi

S11B_BIN="$TMPDIR_TEST/s11b-bin"
mkdir -p "$S11B_BIN"
printf 'S11B_OLD_TRAIL\n' >"$S11B_BIN/trail"
printf 'S11B_OLD_GRAFT\n' >"$S11B_BIN/graft"
chmod 755 "$S11B_BIN/trail" "$S11B_BIN/graft"
S11B_GRAFT_INO=$(python3 -c 'import os, sys; print(os.lstat(sys.argv[1]).st_ino)' "$S11B_BIN/graft")
MV_S11B_SHIM="$SHIM_BASE/mv-s11b"
make_curl_shim "$MV_S11B_SHIM" "tag"
cat >"$MV_S11B_SHIM/mv" <<EOF
#!/bin/sh
case "\$*" in
*.trail.new*) exit 1 ;;
esac
exec "$REAL_MV" "\$@"
EOF
chmod 755 "$MV_S11B_SHIM/mv"

if PATH="$MV_S11B_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s11b" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
	GG_INSTALL_DIR="$S11B_BIN" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s11b.err"; then
	fail "S11b failed trail swap should exit non-zero"
elif [ "$(cat "$S11B_BIN/trail")" = "S11B_OLD_TRAIL" ] && [ "$(cat "$S11B_BIN/graft")" = "S11B_OLD_GRAFT" ] &&
	[ "$(python3 -c 'import os, sys; print(os.lstat(sys.argv[1]).st_ino)' "$S11B_BIN/graft")" = "$S11B_GRAFT_INO" ] &&
	[ ! -e "$S11B_BIN/.trail.old" ] && [ ! -e "$S11B_BIN/.graft.old" ] && [ ! -e "$S11B_BIN/.trail.new" ]; then
	pass "S11b rollback preserves untouched graft inode when trail swap fails"
else
	fail "S11b untouched binary inode changed or backups leaked: $(cat "$TMPDIR_TEST/s11b.err")"
fi

CONC_BIN="$TMPDIR_TEST/conc-bin"
mkdir -p "$CONC_BIN"
printf 'CONC_OLD\n' >"$CONC_BIN/trail"
printf 'CONC_OLD\n' >"$CONC_BIN/graft"
chmod 755 "$CONC_BIN/trail" "$CONC_BIN/graft"
CONC_BARRIER="$TMPDIR_TEST/conc.barrier"
CONC_LOG="$TMPDIR_TEST/conc.seq"
MV_CONC1="$SHIM_BASE/mv-conc1"
MV_CONC2="$SHIM_BASE/mv-conc2"
make_curl_shim "$MV_CONC1" "tag"
make_curl_shim "$MV_CONC2" "tag"
cat >"$MV_CONC1/mv" <<EOF
#!/bin/sh
case "\$*" in
*.trail.new*)
	printf 'p1-start\n' >>"$CONC_LOG"
	: >"$CONC_BARRIER"
	"$REAL_MV" "\$@"
	rc=\$?
	sleep 1
	exit "\$rc"
	;;
*.graft.new*)
	"$REAL_MV" "\$@"
	rc=\$?
	printf 'p1-end\n' >>"$CONC_LOG"
	exit \$rc
	;;
esac
exec "$REAL_MV" "\$@"
EOF
cat >"$MV_CONC2/mv" <<EOF
#!/bin/sh
case "\$*" in
*.trail.new*)
	printf 'p2-start\n' >>"$CONC_LOG"
	;;
*.graft.new*)
	"$REAL_MV" "\$@"
	rc=\$?
	printf 'p2-end\n' >>"$CONC_LOG"
	exit \$rc
	;;
esac
exec "$REAL_MV" "\$@"
EOF
chmod 755 "$MV_CONC1/mv" "$MV_CONC2/mv"

PATH="$MV_CONC1:$PATH" HOME="$TMPDIR_TEST/home-c1" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" GG_INSTALL_DIR="$CONC_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/conc1.err" &
CONC_P1=$!
ci=0
while [ ! -f "$CONC_BARRIER" ] && [ "$ci" -lt 80 ]; do
	sleep 0.1
	ci=$((ci + 1))
done
PATH="$MV_CONC2:$PATH" HOME="$TMPDIR_TEST/home-c2" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-star-crlf" GG_INSTALL_DIR="$CONC_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/conc2.err" &
CONC_P2=$!
CONC_RC1=0
CONC_RC2=0
wait "$CONC_P1" || CONC_RC1=$?
wait "$CONC_P2" || CONC_RC2=$?
CONC_ORDER=$(tr '\n' ',' <"$CONC_LOG" 2>/dev/null || true)
if [ "$CONC_RC1" -eq 0 ] && [ "$CONC_RC2" -eq 0 ] &&
	[ "$CONC_ORDER" = "p1-start,p1-end,p2-start,p2-end," ] &&
	[ "$("$CONC_BIN/trail" --version)" = "trail 0.28.0+gg.starcrlf" ] &&
	[ "$("$CONC_BIN/graft" --version)" = "graft 0.28.0+gg.starcrlf" ] &&
	[ ! -e "$CONC_BIN/.grievousgreps-install.lock" ] && [ ! -e "$CONC_BIN/.trail.new" ] && [ ! -e "$CONC_BIN/.trail.old" ]; then
	pass "concurrent installations serialise cleanly via per-target lock"
else
	fail "concurrent install lock failed (rc=$CONC_RC1,$CONC_RC2 order=$CONC_ORDER): $(cat "$TMPDIR_TEST/conc1.err" "$TMPDIR_TEST/conc2.err")"
fi

KEEP_BIN="$TMPDIR_TEST/keep-bundle-bin"
KEEP_APP="$TMPDIR_TEST/keep-bundle-app"
mkdir -p "$KEEP_BIN" "$KEEP_APP"
printf 'OLD_KEEP_TRAIL\n' >"$KEEP_BIN/trail"
printf 'OLD_KEEP_GRAFT\n' >"$KEEP_BIN/graft"
printf 'KEEP_OLD_BUNDLE\n' >"$KEEP_APP/marker"
chmod 755 "$KEEP_BIN/trail" "$KEEP_BIN/graft"
KEEP_MV_HIT="$TMPDIR_TEST/keep-mv.hit"
KEEP_RESTORE_HIT="$TMPDIR_TEST/keep-restore.hit"
MV_KEEP_APP_SHIM="$SHIM_BASE/mv-keep-app"
make_curl_shim "$MV_KEEP_APP_SHIM" "tag"
cat >"$MV_KEEP_APP_SHIM/mv" <<EOF
#!/bin/sh
if [ "\${1:-}" = "-f" ] && [ "\${2:-}" = "--" ]; then
	case "\${3:-}" in
	*.graft.new) : >"$KEEP_MV_HIT"; exit 1 ;;
	*keep-bundle-app.old.*) : >"$KEEP_RESTORE_HIT"; exit 1 ;;
	esac
fi
exec "$REAL_MV" "\$@"
EOF
chmod 755 "$MV_KEEP_APP_SHIM/mv"

if PATH="$MV_KEEP_APP_SHIM:$PATH" HOME="$TMPDIR_TEST/home-keep-app" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$KEEP_BIN" GG_APP_DIR="$KEEP_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/keep-app.err"; then
	fail "restore_app failure test should have exited non-zero"
else
	kept_old_app=$(find "$TMPDIR_TEST" -maxdepth 1 -type d -name 'keep-bundle-app.old.*' | head -n 1)
	if [ -f "$KEEP_MV_HIT" ] && [ -f "$KEEP_RESTORE_HIT" ] &&
		grep -q 'old bundle kept at' "$TMPDIR_TEST/keep-app.err" &&
		[ -n "$kept_old_app" ] && [ "$(cat "$kept_old_app/marker")" = "KEEP_OLD_BUNDLE" ] &&
		[ "$(cat "$KEEP_BIN/trail")" = "OLD_KEEP_TRAIL" ] && [ "$(cat "$KEEP_BIN/graft")" = "OLD_KEEP_GRAFT" ] &&
		[ -z "$(find "$TMPDIR_TEST" -maxdepth 1 -name 'keep-bundle-app.new.*')" ] &&
		[ ! -e "$KEEP_BIN/.grievousgreps-install.lock" ]; then
		pass "restore_app failure preserves OLD_APP backup whilst cleaning staging and locks"
	else
		fail "restore_app failure deleted OLD_APP or leaked state (kept=$kept_old_app): $(cat "$TMPDIR_TEST/keep-app.err")"
	fi
fi

HANDOFF_BIN="$TMPDIR_TEST/handoff-bin"
mkdir -p "$HANDOFF_BIN"
printf 'HO_OLD\n' >"$HANDOFF_BIN/trail"
printf 'HO_OLD\n' >"$HANDOFF_BIN/graft"
chmod 755 "$HANDOFF_BIN/trail" "$HANDOFF_BIN/graft"
HO_P1_LOCKED="$TMPDIR_TEST/ho-p1.locked"
HO_RELEASED="$TMPDIR_TEST/ho-p1.released"
HO_P2_STAGED="$TMPDIR_TEST/ho-p2.staged"
HO_P1_DONE="$TMPDIR_TEST/ho-p1.done"
HO_P1_SHIM="$SHIM_BASE/ho-p1"
HO_P2_SHIM="$SHIM_BASE/ho-p2"
make_curl_shim "$HO_P1_SHIM" "tag"
make_curl_shim "$HO_P2_SHIM" "tag"
cat >"$HO_P1_SHIM/mv" <<EOF
#!/bin/sh
case "\$*" in
*.trail.new*) : >"$HO_P1_LOCKED" ;;
esac
exec "$REAL_MV" "\$@"
EOF
cat >"$HO_P1_SHIM/rm" <<EOF
#!/bin/sh
case "\$*" in
*.grievousgreps-install.lock* | */.gg-rel.*)
	"$REAL_RM" "\$@"
	rc=\$?
	if [ ! -f "$HO_RELEASED" ]; then
		: >"$HO_RELEASED"
		hi=0
		while [ ! -f "$HO_P2_STAGED" ] && [ "\$hi" -lt 150 ]; do
			sleep 0.1
			hi=\$((hi + 1))
		done
	fi
	exit "\$rc"
	;;
esac
exec "$REAL_RM" "\$@"
EOF
cat >"$HO_P2_SHIM/mv" <<EOF
#!/bin/sh
case "\$*" in
*.trail.new*)
	if [ ! -f "$HO_P2_STAGED" ]; then
		: >"$HO_P2_STAGED"
		hj=0
		while [ ! -f "$HO_P1_DONE" ] && [ "\$hj" -lt 150 ]; do
			sleep 0.1
			hj=\$((hj + 1))
		done
	fi
	;;
esac
exec "$REAL_MV" "\$@"
EOF
chmod 755 "$HO_P1_SHIM/mv" "$HO_P1_SHIM/rm" "$HO_P2_SHIM/mv"

PATH="$HO_P1_SHIM:$PATH" HOME="$TMPDIR_TEST/home-ho1" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" GG_INSTALL_DIR="$HANDOFF_BIN" \
	"$REAL_SH" "$INSTALL_SH" >"$TMPDIR_TEST/ho1.out" 2>"$TMPDIR_TEST/ho1.err" &
HO_P1=$!
hi=0
while [ ! -f "$HO_P1_LOCKED" ] && [ "$hi" -lt 100 ]; do
	sleep 0.1
	hi=$((hi + 1))
done
PATH="$HO_P2_SHIM:$PATH" HOME="$TMPDIR_TEST/home-ho2" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-star-crlf" GG_INSTALL_DIR="$HANDOFF_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/ho2.err" &
HO_P2=$!
HO_RC1=0
HO_RC2=0
wait "$HO_P1" || HO_RC1=$?
HO_PRESERVED=0
if [ -f "$HANDOFF_BIN/.trail.new" ] && [ -f "$HANDOFF_BIN/.trail.old" ] &&
	[ -f "$HANDOFF_BIN/.graft.new" ] && [ -f "$HANDOFF_BIN/.graft.old" ]; then
	HO_PRESERVED=1
fi
: >"$HO_P1_DONE"
wait "$HO_P2" || HO_RC2=$?
if [ "$HO_RC1" -eq 0 ] && [ "$HO_RC2" -eq 0 ] && [ "$HO_PRESERVED" -eq 1 ] &&
	grep -q 'trail graft gg-index' "$TMPDIR_TEST/ho1.out" &&
	[ "$("$HANDOFF_BIN/trail" --version)" = "trail 0.28.0+gg.starcrlf" ] &&
	[ "$("$HANDOFF_BIN/graft" --version)" = "graft 0.28.0+gg.starcrlf" ] &&
	[ ! -e "$HANDOFF_BIN/.grievousgreps-install.lock" ] &&
	[ ! -e "$HANDOFF_BIN/.trail.new" ] && [ ! -e "$HANDOFF_BIN/.trail.old" ]; then
	pass "post-commit EXIT trap skips cleanup and preserves waiting installer .new/.old files"
else
	fail "post-commit EXIT trap handoff raced (rc=$HO_RC1,$HO_RC2 preserved=$HO_PRESERVED): $(cat "$TMPDIR_TEST/ho1.err" "$TMPDIR_TEST/ho2.err")"
fi

PRELOCK_BIN="$TMPDIR_TEST/prelock-bin"
mkdir -p "$PRELOCK_BIN"
printf 'PL_OLD_TRAIL\n' >"$PRELOCK_BIN/trail"
printf 'PL_OLD_GRAFT\n' >"$PRELOCK_BIN/graft"
printf 'PL_OLD_IDX\n' >"$PRELOCK_BIN/gg-index"
chmod 755 "$PRELOCK_BIN/trail" "$PRELOCK_BIN/graft" "$PRELOCK_BIN/gg-index"
PRELOCK_READY="$TMPDIR_TEST/prelock.ready"
PRELOCK_GO="$TMPDIR_TEST/prelock.go"
PRELOCK_P1_SHIM="$SHIM_BASE/prelock-p1"
PRELOCK_TO_SHIM="$SHIM_BASE/prelock-timeout"
PRELOCK_SIG_SHIM="$SHIM_BASE/prelock-sig"
PRELOCK_WAIT="$TMPDIR_TEST/prelock-sig.wait"
make_curl_shim "$PRELOCK_P1_SHIM" "tag"
make_curl_shim "$PRELOCK_TO_SHIM" "tag"
make_curl_shim "$PRELOCK_SIG_SHIM" "tag"
cat >"$PRELOCK_P1_SHIM/mv" <<EOF
#!/bin/sh
case "\$*" in
*.trail.new*)
	if [ ! -f "$PRELOCK_READY" ]; then
		: >"$PRELOCK_READY"
		pi=0
		while [ ! -f "$PRELOCK_GO" ] && [ "\$pi" -lt 150 ]; do
			sleep 0.1
			pi=\$((pi + 1))
		done
	fi
	;;
esac
exec "$REAL_MV" "\$@"
EOF
cat >"$PRELOCK_TO_SHIM/sleep" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "0.1" ]; then
	exit 1
fi
exit 0
EOF
cat >"$PRELOCK_SIG_SHIM/sleep" <<EOF
#!/bin/sh
: >"$PRELOCK_WAIT"
exec "$REAL_SLEEP" 1
EOF
chmod 755 "$PRELOCK_P1_SHIM/mv" "$PRELOCK_TO_SHIM/sleep" "$PRELOCK_SIG_SHIM/sleep"

PATH="$PRELOCK_P1_SHIM:$PATH" HOME="$TMPDIR_TEST/home-pl1" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" GG_INSTALL_DIR="$PRELOCK_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/pl1.err" &
PL_P1=$!
pi=0
while [ ! -f "$PRELOCK_READY" ] && [ "$pi" -lt 100 ]; do
	sleep 0.1
	pi=$((pi + 1))
done

prelock_artifacts_ok() {
	[ -d "$PRELOCK_BIN/.grievousgreps-install.lock" ] &&
		[ -f "$PRELOCK_BIN/.trail.new" ] && [ -f "$PRELOCK_BIN/.trail.old" ] &&
		[ -f "$PRELOCK_BIN/.graft.new" ] && [ -f "$PRELOCK_BIN/.graft.old" ] &&
		[ -f "$PRELOCK_BIN/.gg-index.new" ] && [ -f "$PRELOCK_BIN/.gg-index.old" ]
}

PL_OK=1
if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-pl-smoke" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bad-smoke" GG_INSTALL_DIR="$PRELOCK_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/pl-smoke.err"; then
	PL_OK=0
elif ! grep -q 'cannot run on this system' "$TMPDIR_TEST/pl-smoke.err" || ! prelock_artifacts_ok; then
	PL_OK=0
fi

if PATH="$PRELOCK_TO_SHIM:$PATH" HOME="$TMPDIR_TEST/home-pl-to" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" GG_INSTALL_DIR="$PRELOCK_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/pl-to.err"; then
	PL_OK=0
elif ! grep -q 'timed out waiting for active install lock' "$TMPDIR_TEST/pl-to.err" || ! prelock_artifacts_ok; then
	PL_OK=0
fi

PATH="$PRELOCK_SIG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-pl-sig" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" GG_INSTALL_DIR="$PRELOCK_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/pl-sig.err" &
PL_SIG=$!
si=0
while [ ! -f "$PRELOCK_WAIT" ] && [ "$si" -lt 100 ]; do
	sleep 0.1
	si=$((si + 1))
done
if [ ! -f "$PRELOCK_WAIT" ]; then
	PL_OK=0
fi
kill -TERM "$PL_SIG" 2>/dev/null || true
PL_SIG_RC=0
wait "$PL_SIG" || PL_SIG_RC=$?
if [ "$PL_SIG_RC" -eq 0 ] || ! prelock_artifacts_ok; then
	PL_OK=0
fi

: >"$PRELOCK_GO"
PL_P1_RC=0
wait "$PL_P1" || PL_P1_RC=$?
if [ "$PL_OK" -eq 1 ] && [ "$PL_P1_RC" -eq 0 ] &&
	[ "$("$PRELOCK_BIN/trail" --version)" = "trail 0.28.0+gg.release" ] &&
	[ "$("$PRELOCK_BIN/graft" --version)" = "graft 0.28.0+gg.release" ] &&
	[ "$("$PRELOCK_BIN/gg-index" --version)" = "gg-index 0.1.0" ] &&
	[ ! -e "$PRELOCK_BIN/.grievousgreps-install.lock" ] &&
	[ ! -e "$PRELOCK_BIN/.trail.new" ] && [ ! -e "$PRELOCK_BIN/.trail.old" ]; then
	pass "pre-lock smoke failure, lock timeout and SIGTERM preserve active standalone .new/.old files"
else
	fail "pre-lock standalone cleanup raced (ok=$PL_OK p1=$PL_P1_RC sig=$PL_SIG_RC): $(cat "$TMPDIR_TEST/pl1.err" "$TMPDIR_TEST/pl-smoke.err" "$TMPDIR_TEST/pl-to.err" "$TMPDIR_TEST/pl-sig.err")"
fi

RELSIG_BIN="$TMPDIR_TEST/relsig-bin"
mkdir -p "$RELSIG_BIN"
printf 'RS_OLD\n' >"$RELSIG_BIN/trail"
printf 'RS_OLD\n' >"$RELSIG_BIN/graft"
chmod 755 "$RELSIG_BIN/trail" "$RELSIG_BIN/graft"
RELSIG_P1_LOCKED="$TMPDIR_TEST/relsig-p1.locked"
RELSIG_RELEASED="$TMPDIR_TEST/relsig.released"
RELSIG_P2_LOCKED="$TMPDIR_TEST/relsig-p2.locked"
RELSIG_CHECKED="$TMPDIR_TEST/relsig.checked"
RELSIG_P1_SHIM="$SHIM_BASE/relsig-p1"
RELSIG_P2_SHIM="$SHIM_BASE/relsig-p2"
make_curl_shim "$RELSIG_P1_SHIM" "tag"
make_curl_shim "$RELSIG_P2_SHIM" "tag"
cat >"$RELSIG_P1_SHIM/mv" <<EOF
#!/bin/sh
case "\$*" in
*.trail.new*) : >"$RELSIG_P1_LOCKED" ;;
esac
exec "$REAL_MV" "\$@"
EOF
cat >"$RELSIG_P1_SHIM/rm" <<EOF
#!/bin/sh
case "\$*" in
*.grievousgreps-install.lock* | */.gg-rel.*)
	"$REAL_RM" "\$@"
	if [ ! -f "$RELSIG_RELEASED" ]; then
		: >"$RELSIG_RELEASED"
		ri=0
		while [ ! -f "$RELSIG_P2_LOCKED" ] && [ "\$ri" -lt 150 ]; do
			sleep 0.1
			ri=\$((ri + 1))
		done
		kill -TERM "\$PPID" 2>/dev/null || true
		exit 1
	fi
	exit 0
	;;
esac
exec "$REAL_RM" "\$@"
EOF
cat >"$RELSIG_P2_SHIM/mv" <<EOF
#!/bin/sh
case "\$*" in
*.trail.new*)
	if [ ! -f "$RELSIG_P2_LOCKED" ]; then
		: >"$RELSIG_P2_LOCKED"
		rj=0
		while [ ! -f "$RELSIG_CHECKED" ] && [ "\$rj" -lt 150 ]; do
			sleep 0.1
			rj=\$((rj + 1))
		done
	fi
	;;
esac
exec "$REAL_MV" "\$@"
EOF
chmod 755 "$RELSIG_P1_SHIM/mv" "$RELSIG_P1_SHIM/rm" "$RELSIG_P2_SHIM/mv"

PATH="$RELSIG_P1_SHIM:$PATH" HOME="$TMPDIR_TEST/home-rs1" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" GG_INSTALL_DIR="$RELSIG_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/rs1.err" &
RS_P1=$!
ri=0
while [ ! -f "$RELSIG_P1_LOCKED" ] && [ "$ri" -lt 100 ]; do
	sleep 0.1
	ri=$((ri + 1))
done
PATH="$RELSIG_P2_SHIM:$PATH" HOME="$TMPDIR_TEST/home-rs2" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-star-crlf" GG_INSTALL_DIR="$RELSIG_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/rs2.err" &
RS_P2=$!
RS_RC1=0
wait "$RS_P1" || RS_RC1=$?
RS_LOCK_OWNER=""
if [ -d "$RELSIG_BIN/.grievousgreps-install.lock" ] && [ -f "$RELSIG_BIN/.grievousgreps-install.lock/pid" ]; then
	RS_LOCK_OWNER=$(cat "$RELSIG_BIN/.grievousgreps-install.lock/pid")
fi
: >"$RELSIG_CHECKED"
RS_RC2=0
wait "$RS_P2" || RS_RC2=$?
if [ "$RS_RC1" -ne 0 ] && [ "$RS_RC2" -eq 0 ] && [ "$RS_LOCK_OWNER" = "$RS_P2" ] &&
	[ "$("$RELSIG_BIN/trail" --version)" = "trail 0.28.0+gg.starcrlf" ] &&
	[ -z "$(find "$RELSIG_BIN" -maxdepth 1 \( -name '*.grievousgreps-install.lock*' -o -name '.gg-rel.*' \))" ]; then
	pass "SIGTERM and non-zero rm exit after lock removal preserve waiter's newly acquired lock"
else
	fail "release_locks signal window raced (rc1=$RS_RC1 rc2=$RS_RC2 owner=$RS_LOCK_OWNER p2=$RS_P2): $(cat "$TMPDIR_TEST/rs1.err" "$TMPDIR_TEST/rs2.err")"
fi

# S17a: shielded lock ownership read survives SIGTERM and failing cat does not treat own lock as foreign
S17A_BIN="$TMPDIR_TEST/s17a-bin"
mkdir -p "$S17A_BIN"
S17A_HIT="$TMPDIR_TEST/s17a.hit"
S17A_SURVIVED="$TMPDIR_TEST/s17a.survived"
S17A_SHIM="$SHIM_BASE/s17a-cat"
make_curl_shim "$S17A_SHIM" "tag"
cat >"$S17A_SHIM/cat" <<EOF
#!/bin/sh
case "\$*" in
*.grievousgreps-install.lock/pid*)
	if [ ! -f "$S17A_HIT" ]; then
		: >"$S17A_HIT"
		kill -TERM 0
		sleep 0.2
		: >"$S17A_SURVIVED"
	fi
	;;
esac
exec "$REAL_CAT" "\$@"
EOF
chmod 755 "$S17A_SHIM/cat"

if PATH="$S17A_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s17a" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
	GG_INSTALL_DIR="$S17A_BIN" "$RUN_NEW_SESSION" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s17a.err"; then
	fail "S17a process-group SIGTERM during cat ownership read should exit non-zero"
elif [ -f "$S17A_HIT" ] && [ -f "$S17A_SURVIVED" ] &&
	[ -z "$(find "$S17A_BIN" -maxdepth 1 \( -name '*.grievousgreps-install.lock*' -o -name '.gg-rel.*' \))" ]; then
	pass "S17a run_shielded cat survives process-group SIGTERM without orphaning lock"
else
	fail "S17a shielded cat ownership read failed or leaked lock: $(cat "$TMPDIR_TEST/s17a.err")"
fi

S17A2_BIN="$TMPDIR_TEST/s17a2-bin"
mkdir -p "$S17A2_BIN"
S17A2_HIT="$TMPDIR_TEST/s17a2.hit"
S17A2_SHIM="$SHIM_BASE/s17a2-cat"
make_curl_shim "$S17A2_SHIM" "tag"
cat >"$S17A2_SHIM/cat" <<EOF
#!/bin/sh
case "\$*" in
*.grievousgreps-install.lock/pid*)
	if [ ! -f "$S17A2_HIT" ]; then
		: >"$S17A2_HIT"
		kill -TERM 0
		exit 1
	fi
	;;
esac
exec "$REAL_CAT" "\$@"
EOF
chmod 755 "$S17A2_SHIM/cat"

if PATH="$S17A2_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s17a2" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
	GG_INSTALL_DIR="$S17A2_BIN" "$RUN_NEW_SESSION" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s17a2.err"; then
	fail "S17a2 failing cat + SIGTERM should exit non-zero"
elif [ -f "$S17A2_HIT" ] &&
	[ -z "$(find "$S17A2_BIN" -maxdepth 1 \( -name '*.grievousgreps-install.lock*' -o -name '.gg-rel.*' \))" ]; then
	pass "S17a2 failing cat ownership read detaches and cleans own lock instead of treating it as foreign"
else
	fail "S17a2 failing cat orphaned lock: $(cat "$TMPDIR_TEST/s17a2.err")"
fi

# S17b: atomic detach + partial rm deleting .gg-rel.*/lock/pid + SIGTERM cleans detached lock without hurting waiter
S17B_BIN="$TMPDIR_TEST/s17b-bin"
mkdir -p "$S17B_BIN"
printf 'S17B_OLD\n' >"$S17B_BIN/trail"
printf 'S17B_OLD\n' >"$S17B_BIN/graft"
chmod 755 "$S17B_BIN/trail" "$S17B_BIN/graft"
S17B_P1_LOCKED="$TMPDIR_TEST/s17b-p1.locked"
S17B_PARTIAL="$TMPDIR_TEST/s17b.partial"
S17B_P1_STAGE_FILE="$TMPDIR_TEST/s17b-p1.stage"
S17B_P2_LOCKED="$TMPDIR_TEST/s17b-p2.locked"
S17B_CHECKED="$TMPDIR_TEST/s17b.checked"
S17B_P1_SHIM="$SHIM_BASE/s17b-p1"
S17B_P2_SHIM="$SHIM_BASE/s17b-p2"
make_curl_shim "$S17B_P1_SHIM" "tag"
make_curl_shim "$S17B_P2_SHIM" "tag"
cat >"$S17B_P1_SHIM/mv" <<EOF
#!/bin/sh
case "\$*" in
*.trail.new*) : >"$S17B_P1_LOCKED" ;;
esac
exec "$REAL_MV" "\$@"
EOF
cat >"$S17B_P1_SHIM/rm" <<EOF
#!/bin/sh
last=""
for a in "\$@"; do
	last="\$a"
done
case "\$last" in
*/.gg-rel.*)
	if [ ! -f "$S17B_PARTIAL" ]; then
		: >"$S17B_PARTIAL"
		printf '%s\n' "\$last" >"$S17B_P1_STAGE_FILE"
		"$REAL_RM" -f -- "\$last/lock/pid"
		si=0
		while [ ! -f "$S17B_P2_LOCKED" ] && [ "\$si" -lt 150 ]; do
			sleep 0.1
			si=\$((si + 1))
		done
		kill -TERM "\$PPID" 2>/dev/null || true
		exit 1
	fi
	;;
esac
exec "$REAL_RM" "\$@"
EOF
cat >"$S17B_P2_SHIM/mv" <<EOF
#!/bin/sh
case "\$*" in
*.trail.new*)
	if [ ! -f "$S17B_P2_LOCKED" ]; then
		: >"$S17B_P2_LOCKED"
		sj=0
		while [ ! -f "$S17B_CHECKED" ] && [ "\$sj" -lt 150 ]; do
			sleep 0.1
			sj=\$((sj + 1))
		done
	fi
	;;
esac
exec "$REAL_MV" "\$@"
EOF
chmod 755 "$S17B_P1_SHIM/mv" "$S17B_P1_SHIM/rm" "$S17B_P2_SHIM/mv"

PATH="$S17B_P1_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s17b1" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" GG_INSTALL_DIR="$S17B_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s17b1.err" &
S17B_P1=$!
si=0
while [ ! -f "$S17B_P1_LOCKED" ] && [ "$si" -lt 100 ]; do
	sleep 0.1
	si=$((si + 1))
done
PATH="$S17B_P2_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s17b2" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-star-crlf" GG_INSTALL_DIR="$S17B_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s17b2.err" &
S17B_P2=$!
S17B_RC1=0
wait "$S17B_P1" || S17B_RC1=$?
S17B_LOCK_OWNER=""
if [ -d "$S17B_BIN/.grievousgreps-install.lock" ] && [ -f "$S17B_BIN/.grievousgreps-install.lock/pid" ]; then
	S17B_LOCK_OWNER=$(cat "$S17B_BIN/.grievousgreps-install.lock/pid")
fi
S17B_P1_STAGE=$(cat "$S17B_P1_STAGE_FILE" 2>/dev/null || true)
S17B_LEFTOVER_REL=$(find "$S17B_BIN" -maxdepth 1 -name '*.releasing.*')
S17B_DETACHED_LOCK=$(find "$S17B_BIN" -maxdepth 2 -path '*/.gg-rel.*/lock')
: >"$S17B_CHECKED"
S17B_RC2=0
wait "$S17B_P2" || S17B_RC2=$?
if [ "$S17B_RC1" -ne 0 ] && [ "$S17B_RC2" -eq 0 ] && [ -f "$S17B_PARTIAL" ] &&
	[ -n "$S17B_P1_STAGE" ] && [ ! -e "$S17B_P1_STAGE" ] &&
	[ -z "$S17B_LEFTOVER_REL" ] && [ -z "$S17B_DETACHED_LOCK" ] && [ "$S17B_LOCK_OWNER" = "$S17B_P2" ] &&
	[ "$("$S17B_BIN/trail" --version)" = "trail 0.28.0+gg.starcrlf" ] &&
	[ -z "$(find "$S17B_BIN" -maxdepth 1 \( -name '*.grievousgreps-install.lock*' -o -name '.gg-rel.*' \))" ]; then
	pass "S17b partial rm deleting .gg-rel.*/lock/pid + SIGTERM cleans detached lock and preserves waiter's lock"
else
	fail "S17b partial rm raced or leaked lock (rc1=$S17B_RC1 rc2=$S17B_RC2 owner=$S17B_LOCK_OWNER p2=$S17B_P2 p1_stage=$S17B_P1_STAGE rel=$S17B_LEFTOVER_REL det=$S17B_DETACHED_LOCK): $(cat "$TMPDIR_TEST/s17b1.err" "$TMPDIR_TEST/s17b2.err")"
fi

# S17b2: external partial removal of $lock_dir/pid before mv + SIGTERM still detaches and removes lock
S17B2_BIN="$TMPDIR_TEST/s17b2-bin"
mkdir -p "$S17B2_BIN"
S17B2_HIT="$TMPDIR_TEST/s17b2.hit"
S17B2_SHIM="$SHIM_BASE/s17b2-cat"
make_curl_shim "$S17B2_SHIM" "tag"
cat >"$S17B2_SHIM/cat" <<EOF
#!/bin/sh
last=""
for a in "\$@"; do
	last="\$a"
done
case "\$last" in
*.grievousgreps-install.lock/pid)
	if [ ! -f "$S17B2_HIT" ]; then
		: >"$S17B2_HIT"
		"$REAL_RM" -f -- "\$last"
		kill -TERM 0
		exit 1
	fi
	;;
esac
exec "$REAL_CAT" "\$@"
EOF
chmod 755 "$S17B2_SHIM/cat"

if PATH="$S17B2_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s17b2-pre" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
	GG_INSTALL_DIR="$S17B2_BIN" "$RUN_NEW_SESSION" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s17b2-pre.err"; then
	fail "S17b2 external pid deletion + SIGTERM should exit non-zero"
elif [ -f "$S17B2_HIT" ] &&
	[ -z "$(find "$S17B2_BIN" -maxdepth 1 \( -name '*.grievousgreps-install.lock*' -o -name '.gg-rel.*' \))" ]; then
	pass "S17b2 external deletion of lock pid before mv still detaches and removes own lock"
else
	fail "S17b2 external pid deletion orphaned lock: $(cat "$TMPDIR_TEST/s17b2-pre.err")"
fi

# S17c: mv renames .lock -> .gg-rel.*/lock, P2 immediately runs mkdir .lock (before writing pid), P1 mv exits non-zero
S17C_BIN="$TMPDIR_TEST/s17c-bin"
mkdir -p "$S17C_BIN"
printf 'S17C_OLD\n' >"$S17C_BIN/trail"
printf 'S17C_OLD\n' >"$S17C_BIN/graft"
chmod 755 "$S17C_BIN/trail" "$S17C_BIN/graft"
S17C_P1_LOCKED="$TMPDIR_TEST/s17c-p1.locked"
S17C_MV_HIT="$TMPDIR_TEST/s17c-mv.hit"
S17C_P1_STAGE_FILE="$TMPDIR_TEST/s17c-p1.stage"
S17C_P2_LOCKED_NOPID="$TMPDIR_TEST/s17c-p2.nopid"
S17C_P1_DONE="$TMPDIR_TEST/s17c-p1.done"
S17C_P1_SHIM="$SHIM_BASE/s17c-p1"
S17C_P2_SHIM="$SHIM_BASE/s17c-p2"
make_curl_shim "$S17C_P1_SHIM" "tag"
make_curl_shim "$S17C_P2_SHIM" "tag"
cat >"$S17C_P1_SHIM/mv" <<EOF
#!/bin/sh
case "\$*" in
*.trail.new*) : >"$S17C_P1_LOCKED" ;;
esac
last=""
for a in "\$@"; do
	last="\$a"
done
case "\$last" in
*/.gg-rel.*/lock)
	"$REAL_MV" "\$@"
	if [ ! -f "$S17C_MV_HIT" ]; then
		: >"$S17C_MV_HIT"
		printf '%s\n' "\${last%/*}" >"$S17C_P1_STAGE_FILE"
		sk=0
		while [ ! -f "$S17C_P2_LOCKED_NOPID" ] && [ "\$sk" -lt 150 ]; do
			sleep 0.1
			sk=\$((sk + 1))
		done
		kill -TERM "\$PPID" 2>/dev/null || true
		exit 1
	fi
	exit 0
	;;
esac
exec "$REAL_MV" "\$@"
EOF
cat >"$S17C_P2_SHIM/mkdir" <<EOF
#!/bin/sh
"$REAL_MKDIR" "\$@"
rc=\$?
last=""
for a in "\$@"; do
	last="\$a"
done
case "\$last" in
*.grievousgreps-install.lock)
	if [ "\$rc" -eq 0 ] && [ ! -f "$S17C_P2_LOCKED_NOPID" ]; then
		: >"$S17C_P2_LOCKED_NOPID"
		sk=0
		while [ ! -f "$S17C_P1_DONE" ] && [ "\$sk" -lt 150 ]; do
			sleep 0.1
			sk=\$((sk + 1))
		done
	fi
	;;
esac
exit "\$rc"
EOF
chmod 755 "$S17C_P1_SHIM/mv" "$S17C_P2_SHIM/mkdir"

PATH="$S17C_P1_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s17c1" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" GG_INSTALL_DIR="$S17C_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s17c1.err" &
S17C_P1=$!
sk=0
while [ ! -f "$S17C_P1_LOCKED" ] && [ "$sk" -lt 100 ]; do
	sleep 0.1
	sk=$((sk + 1))
done
PATH="$S17C_P2_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s17c2" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-star-crlf" GG_INSTALL_DIR="$S17C_BIN" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s17c2.err" &
S17C_P2=$!
S17C_RC1=0
wait "$S17C_P1" || S17C_RC1=$?
S17C_P2_LOCK_ALIVE=0
if [ -d "$S17C_BIN/.grievousgreps-install.lock" ] && [ ! -e "$S17C_BIN/.grievousgreps-install.lock/pid" ]; then
	S17C_P2_LOCK_ALIVE=1
fi
S17C_P1_STAGE=$(cat "$S17C_P1_STAGE_FILE" 2>/dev/null || true)
S17C_DETACHED_LOCK=$(find "$S17C_BIN" -maxdepth 2 -path '*/.gg-rel.*/lock')
: >"$S17C_P1_DONE"
S17C_RC2=0
wait "$S17C_P2" || S17C_RC2=$?
if [ "$S17C_RC1" -ne 0 ] && [ "$S17C_RC2" -eq 0 ] && [ -f "$S17C_MV_HIT" ] && [ -f "$S17C_P2_LOCKED_NOPID" ] &&
	[ "$S17C_P2_LOCK_ALIVE" -eq 1 ] && [ -n "$S17C_P1_STAGE" ] && [ ! -e "$S17C_P1_STAGE" ] && [ -z "$S17C_DETACHED_LOCK" ] &&
	[ "$("$S17C_BIN/trail" --version)" = "trail 0.28.0+gg.starcrlf" ] &&
	[ -z "$(find "$S17C_BIN" -maxdepth 1 \( -name '*.grievousgreps-install.lock*' -o -name '.gg-rel.*' \))" ]; then
	pass "S17c mv non-zero exit after rename reconciles to detached lock, preserves waiter lock lacking pid, and leaves zero .gg-rel.* residue"
else
	fail "S17c mv target reconciliation failed (rc1=$S17C_RC1 rc2=$S17C_RC2 alive=$S17C_P2_LOCK_ALIVE p1_stage=$S17C_P1_STAGE det=$S17C_DETACHED_LOCK): $(cat "$TMPDIR_TEST/s17c1.err" "$TMPDIR_TEST/s17c2.err" 2>/dev/null || true)"
fi

# S18: acquire_lock pid write failure atomically detaches non-empty lock and cleanup retry removes .gg-rel.*
S18_BIN="$TMPDIR_TEST/s18-bin"
S18_APP="$TMPDIR_TEST/s18-app"
mkdir -p "$S18_BIN" "$S18_APP"
printf 'S18_OLD_TRAIL\n' >"$S18_BIN/trail"
printf 'S18_OLD_GRAFT\n' >"$S18_BIN/graft"
printf 'S18_OLD_BUNDLE\n' >"$S18_APP/marker"
chmod 755 "$S18_BIN/trail" "$S18_BIN/graft"
S18_MKDIR_HIT="$TMPDIR_TEST/s18-mkdir.hit"
S18_RM_HIT="$TMPDIR_TEST/s18-rm.hit"
S18_SHIM="$SHIM_BASE/s18-shim"
make_curl_shim "$S18_SHIM" "tag"
cat >"$S18_SHIM/mkdir" <<EOF
#!/bin/sh
"$REAL_MKDIR" "\$@"
rc=\$?
last=""
for a in "\$@"; do
	last="\$a"
done
case "\$last" in
*.grievousgreps-install.lock)
	if [ "\$rc" -eq 0 ] && [ ! -f "$S18_MKDIR_HIT" ]; then
		: >"$S18_MKDIR_HIT"
		"$REAL_MKDIR" "\$last/pid"
	fi
	;;
esac
exit "\$rc"
EOF
cat >"$S18_SHIM/rm" <<EOF
#!/bin/sh
last=""
for a in "\$@"; do
	last="\$a"
done
case "\$last" in
*/.gg-rel.*)
	if [ ! -f "$S18_RM_HIT" ]; then
		: >"$S18_RM_HIT"
		kill -TERM "\$PPID" 2>/dev/null || true
		exit 1
	fi
	;;
esac
exec "$REAL_RM" "\$@"
EOF
chmod 755 "$S18_SHIM/mkdir" "$S18_SHIM/rm"

if PATH="$S18_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s18" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S18_BIN" GG_APP_DIR="$S18_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s18.err"; then
	fail "S18 lock pid write failure + rm retry should exit non-zero"
elif [ -f "$S18_MKDIR_HIT" ] && [ -f "$S18_RM_HIT" ] &&
	[ -z "$(find "$S18_BIN" -maxdepth 1 \( -name '*.grievousgreps-install.lock*' -o -name '.gg-rel.*' \))" ] &&
	[ -z "$(find "$TMPDIR_TEST" -maxdepth 1 \( -name '.s18-app.grievousgreps-install.lock*' -o -name '.gg-rel.*' \))" ] &&
	[ "$(cat "$S18_BIN/trail")" = "S18_OLD_TRAIL" ] && [ "$(cat "$S18_APP/marker")" = "S18_OLD_BUNDLE" ] &&
	PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s18-next" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S18_BIN" GG_APP_DIR="$S18_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s18-next.err" &&
	[ "$("$S18_BIN/trail" --version)" = "trail 0.28.0+gg.bundle" ]; then
	pass "S18 lock pid write failure atomically detaches lock, cleanup retries .gg-rel.* without pid, and next install succeeds"
else
	fail "S18 lock pid failure leaked lock or blocked next install: $(cat "$TMPDIR_TEST/s18.err" "$TMPDIR_TEST/s18-next.err" 2>/dev/null || true)"
fi

S18A_BIN="$TMPDIR_TEST/s18a-bin"
mkdir -p "$S18A_BIN"
S18A_MKDIR_HIT="$TMPDIR_TEST/s18a-mkdir.hit"
S18A_SHIM="$SHIM_BASE/s18a-shim"
make_curl_shim "$S18A_SHIM" "tag"
cat >"$S18A_SHIM/mkdir" <<EOF
#!/bin/sh
"$REAL_MKDIR" "\$@"
rc=\$?
last=""
for a in "\$@"; do
	last="\$a"
done
case "\$last" in
*.grievousgreps-install.lock)
	if [ "\$rc" -eq 0 ] && [ ! -f "$S18A_MKDIR_HIT" ]; then
		: >"$S18A_MKDIR_HIT"
		"$REAL_MKDIR" "\$last/pid"
	fi
	;;
esac
exit "\$rc"
EOF
chmod 755 "$S18A_SHIM/mkdir"

if PATH="$S18A_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s18a" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
	GG_INSTALL_DIR="$S18A_BIN" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s18a.err"; then
	fail "S18a lock pid write failure should exit non-zero"
elif [ -f "$S18A_MKDIR_HIT" ] && grep -q 'could not record lock ownership' "$TMPDIR_TEST/s18a.err" &&
	[ -z "$(find "$S18A_BIN" -maxdepth 1 \( -name '*.grievousgreps-install.lock*' -o -name '.gg-rel.*' \))" ]; then
	pass "S18a lock pid write failure reports error and leaves zero residual lock dirs"
else
	fail "S18a lock pid write failure unexpected error or leftover lock: $(cat "$TMPDIR_TEST/s18a.err")"
fi

# S19: pre-existing .grievousgreps-install.lock.releasing.$$ (same PID) and .releasing.* canaries survive untouched
S19_BIN="$TMPDIR_TEST/s19-bin"
S19_APP="$TMPDIR_TEST/s19-app"
mkdir -p "$S19_BIN" "$S19_APP"
S19_PID_FILE="$TMPDIR_TEST/s19.pid"
S19_RUNNER="$TMPDIR_TEST/s19-runner"
cat >"$S19_RUNNER" <<'EOF'
#!/bin/sh
pid_file="$1"
bin_dir="$2"
app_dir="$3"
shift 3
printf '%s\n' "$$" >"$pid_file"
mkdir -p "$bin_dir/.grievousgreps-install.lock.releasing.$$"
printf 'S19_CANARY\n' >"$bin_dir/.grievousgreps-install.lock.releasing.$$/canary"
mkdir -p "$bin_dir/.grievousgreps-install.lock.releasing.999999"
printf 'S19_STALE_CANARY\n' >"$bin_dir/.grievousgreps-install.lock.releasing.999999/canary"
app_parent=$(dirname -- "$app_dir")
app_base=$(basename -- "$app_dir")
mkdir -p "$app_parent/.${app_base}.grievousgreps-install.lock.releasing.$$"
printf 'S19_APP_CANARY\n' >"$app_parent/.${app_base}.grievousgreps-install.lock.releasing.$$/canary"
exec "$@"
EOF
chmod 755 "$S19_RUNNER"

if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s19" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S19_BIN" GG_APP_DIR="$S19_APP" \
	"$S19_RUNNER" "$S19_PID_FILE" "$S19_BIN" "$S19_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s19.err" &&
	S19_PID=$(cat "$S19_PID_FILE") &&
	[ "$("$S19_BIN/trail" --version)" = "trail 0.28.0+gg.bundle" ] &&
	[ "$(cat "$S19_BIN/.grievousgreps-install.lock.releasing.$S19_PID/canary")" = "S19_CANARY" ] &&
	[ "$(cat "$S19_BIN/.grievousgreps-install.lock.releasing.999999/canary")" = "S19_STALE_CANARY" ] &&
	[ "$(cat "$TMPDIR_TEST/.s19-app.grievousgreps-install.lock.releasing.$S19_PID/canary")" = "S19_APP_CANARY" ] &&
	[ ! -e "$S19_BIN/.grievousgreps-install.lock" ] &&
	[ ! -e "$TMPDIR_TEST/.s19-app.grievousgreps-install.lock" ] &&
	[ -z "$(find "$S19_BIN" "$TMPDIR_TEST" -maxdepth 1 -name '.gg-rel.*')" ]; then
	pass "S19 pre-existing .grievousgreps-install.lock.releasing.* canaries survive untouched whilst install succeeds"
else
	fail "S19 pre-existing .releasing.* canary damaged or install failed: $(cat "$TMPDIR_TEST/s19.err" 2>/dev/null || true)"
fi

# S23a: simulated mktemp failure on 1st lock fails cleanly without creating lock or .gg-rel.*
S23A_ROOT="$TMPDIR_TEST/s23a-root"
S23A_BIN="$S23A_ROOT/bin"
S23A_APP="$S23A_ROOT/app"
mkdir -p "$S23A_BIN" "$S23A_APP"
printf 'S23A_OLD_TRAIL\n' >"$S23A_BIN/trail"
printf 'S23A_OLD_GRAFT\n' >"$S23A_BIN/graft"
printf 'S23A_OLD_BUNDLE\n' >"$S23A_APP/marker"
chmod 755 "$S23A_BIN/trail" "$S23A_BIN/graft"
S23A_HIT="$TMPDIR_TEST/s23a-mktemp.hit"
S23A_SHIM="$SHIM_BASE/s23a-shim"
make_curl_shim "$S23A_SHIM" "tag"
cat >"$S23A_SHIM/mktemp" <<EOF
#!/bin/sh
case "\$*" in
*.gg-rel.XXXXXX*)
	: >"$S23A_HIT"
	exit 1
	;;
esac
exec "$REAL_MKTEMP" "\$@"
EOF
chmod 755 "$S23A_SHIM/mktemp"

if PATH="$S23A_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s23a" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S23A_BIN" GG_APP_DIR="$S23A_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s23a.err"; then
	fail "S23a simulated mktemp failure on 1st lock should exit non-zero"
elif [ -f "$S23A_HIT" ] && grep -q 'could not reserve lock staging directory' "$TMPDIR_TEST/s23a.err" &&
	[ -z "$(find "$S23A_ROOT" \( -name '*.grievousgreps-install.lock*' -o -name '.gg-rel.*' \))" ] &&
	[ "$(cat "$S23A_BIN/trail")" = "S23A_OLD_TRAIL" ] && [ "$(cat "$S23A_APP/marker")" = "S23A_OLD_BUNDLE" ]; then
	pass "S23a mktemp failure on 1st lock fails cleanly without creating lock or .gg-rel.*"
else
	fail "S23a mktemp failure leaked lock/stage or mutated install: $(cat "$TMPDIR_TEST/s23a.err" 2>/dev/null || true)"
fi

# S23b: simulated mktemp failure on LOCK_APP cleanly releases LOCK_BIN via pre-reserved stage without calling mktemp
S23B_ROOT="$TMPDIR_TEST/s23b-root"
S23B_BIN="$S23B_ROOT/bin"
S23B_APP="$S23B_ROOT/app"
mkdir -p "$S23B_BIN" "$S23B_APP"
printf 'S23B_OLD_TRAIL\n' >"$S23B_BIN/trail"
printf 'S23B_OLD_GRAFT\n' >"$S23B_BIN/graft"
printf 'S23B_OLD_BUNDLE\n' >"$S23B_APP/marker"
chmod 755 "$S23B_BIN/trail" "$S23B_BIN/graft"
S23B_MK1="$TMPDIR_TEST/s23b-mk1.hit"
S23B_MK2="$TMPDIR_TEST/s23b-mk2.hit"
S23B_MK_LOG="$TMPDIR_TEST/s23b-mk.log"
S23B_MK_EXTRA="$TMPDIR_TEST/s23b-mk.extra"
S23B_BIN_LOCKED="$TMPDIR_TEST/s23b-bin.locked"
S23B_APP_LOCKED="$TMPDIR_TEST/s23b-app.locked"
S23B_SHIM="$SHIM_BASE/s23b-shim"
make_curl_shim "$S23B_SHIM" "tag"
cat >"$S23B_SHIM/mktemp" <<EOF
#!/bin/sh
case "\$*" in
*.gg-rel.XXXXXX*)
	printf '1\n' >>"$S23B_MK_LOG"
	if [ ! -f "$S23B_MK1" ]; then
		: >"$S23B_MK1"
		exec "$REAL_MKTEMP" "\$@"
	fi
	: >"$S23B_MK2"
	exit 1
	;;
esac
if [ -f "$S23B_MK1" ]; then
	: >"$S23B_MK_EXTRA"
fi
exec "$REAL_MKTEMP" "\$@"
EOF
cat >"$S23B_SHIM/mkdir" <<EOF
#!/bin/sh
last=""
for a in "\$@"; do
	last="\$a"
done
case "\$last" in
*/s23b-root/bin/.grievousgreps-install.lock) : >"$S23B_BIN_LOCKED" ;;
*/s23b-root/.app.grievousgreps-install.lock) : >"$S23B_APP_LOCKED" ;;
esac
exec "$REAL_MKDIR" "\$@"
EOF
chmod 755 "$S23B_SHIM/mktemp" "$S23B_SHIM/mkdir"

if PATH="$S23B_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s23b" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S23B_BIN" GG_APP_DIR="$S23B_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s23b.err"; then
	fail "S23b simulated mktemp failure on LOCK_APP should exit non-zero"
elif [ -f "$S23B_MK1" ] && [ -f "$S23B_MK2" ] && [ -f "$S23B_MK_LOG" ] &&
	[ "$(wc -l <"$S23B_MK_LOG")" -eq 2 ] && [ ! -e "$S23B_MK_EXTRA" ] &&
	[ -f "$S23B_BIN_LOCKED" ] && [ ! -e "$S23B_APP_LOCKED" ] &&
	grep -q 'could not reserve lock staging directory' "$TMPDIR_TEST/s23b.err" &&
	[ -z "$(find "$S23B_ROOT" \( -name '*.grievousgreps-install.lock*' -o -name '.gg-rel.*' \))" ] &&
	[ "$(cat "$S23B_BIN/trail")" = "S23B_OLD_TRAIL" ] && [ "$(cat "$S23B_APP/marker")" = "S23B_OLD_BUNDLE" ] &&
	PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s23b-next" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S23B_BIN" GG_APP_DIR="$S23B_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s23b-next.err" &&
	[ "$("$S23B_BIN/trail" --version)" = "trail 0.28.0+gg.bundle" ]; then
	pass "S23b mktemp failure on LOCK_APP releases acquired LOCK_BIN using pre-reserved stage without calling mktemp"
else
	fail "S23b mktemp failure on LOCK_APP leaked lock or blocked next install: $(cat "$TMPDIR_TEST/s23b.err" "$TMPDIR_TEST/s23b-next.err" 2>/dev/null || true)"
fi

S23B2_ROOT="$TMPDIR_TEST/s23b2-root"
S23B2_BIN="$S23B2_ROOT/bin"
mkdir -p "$S23B2_BIN"
S23B2_MK1="$TMPDIR_TEST/s23b2-mk1.hit"
S23B2_MK2="$TMPDIR_TEST/s23b2-mk2.hit"
S23B2_MK_LOG="$TMPDIR_TEST/s23b2-mk.log"
S23B2_MK_EXTRA="$TMPDIR_TEST/s23b2-mk.extra"
S23B2_MKDIR_HIT="$TMPDIR_TEST/s23b2-mkdir.hit"
S23B2_SHIM="$SHIM_BASE/s23b2-shim"
make_curl_shim "$S23B2_SHIM" "tag"
cat >"$S23B2_SHIM/mktemp" <<EOF
#!/bin/sh
case "\$*" in
*.gg-rel.XXXXXX*)
	printf '1\n' >>"$S23B2_MK_LOG"
	if [ ! -f "$S23B2_MK1" ]; then
		: >"$S23B2_MK1"
		exec "$REAL_MKTEMP" "\$@"
	fi
	: >"$S23B2_MK2"
	exit 1
	;;
esac
if [ -f "$S23B2_MK1" ]; then
	: >"$S23B2_MK_EXTRA"
fi
exec "$REAL_MKTEMP" "\$@"
EOF
cat >"$S23B2_SHIM/mkdir" <<EOF
#!/bin/sh
"$REAL_MKDIR" "\$@"
rc=\$?
last=""
for a in "\$@"; do
	last="\$a"
done
case "\$last" in
*.grievousgreps-install.lock)
	if [ "\$rc" -eq 0 ] && [ ! -f "$S23B2_MKDIR_HIT" ]; then
		: >"$S23B2_MKDIR_HIT"
		"$REAL_MKDIR" "\$last/pid"
	fi
	;;
esac
exit "\$rc"
EOF
chmod 755 "$S23B2_SHIM/mktemp" "$S23B2_SHIM/mkdir"

if PATH="$S23B2_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s23b2" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
	GG_INSTALL_DIR="$S23B2_BIN" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s23b2.err"; then
	fail "S23b2 PID-write failure should exit non-zero"
elif [ -f "$S23B2_MK1" ] && [ ! -e "$S23B2_MK2" ] && [ -f "$S23B2_MK_LOG" ] &&
	[ "$(wc -l <"$S23B2_MK_LOG")" -eq 1 ] && [ ! -e "$S23B2_MK_EXTRA" ] &&
	[ -f "$S23B2_MKDIR_HIT" ] &&
	grep -q 'could not record lock ownership' "$TMPDIR_TEST/s23b2.err" &&
	[ -z "$(find "$S23B2_ROOT" \( -name '*.grievousgreps-install.lock*' -o -name '.gg-rel.*' \))" ] &&
	PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s23b2-next" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
	GG_INSTALL_DIR="$S23B2_BIN" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s23b2-next.err" &&
	[ "$("$S23B2_BIN/trail" --version)" = "trail 0.28.0+gg.release" ]; then
	pass "S23b2 PID-write failure releases lock via pre-reserved stage with zero extra mktemp calls"
else
	fail "S23b2 PID-write failure called mktemp or leaked lock: $(cat "$TMPDIR_TEST/s23b2.err" "$TMPDIR_TEST/s23b2-next.err" 2>/dev/null || true)"
fi

# S23c: timeout and SIGTERM while waiting on foreign lock remove waiter's pre-reserved .gg-rel.* without disturbing foreign lock
S23C_BIN="$TMPDIR_TEST/s23c-bin"
mkdir -p "$S23C_BIN/.grievousgreps-install.lock"
printf '999999\n' >"$S23C_BIN/.grievousgreps-install.lock/pid"
printf 'S23C_FOREIGN\n' >"$S23C_BIN/.grievousgreps-install.lock/canary"
S23C_TO_STAGE="$TMPDIR_TEST/s23c-to-stage.hit"
S23C_TO_SHIM="$SHIM_BASE/s23c-to-shim"
S23C_SIG_SHIM="$SHIM_BASE/s23c-sig-shim"
S23C_SIG_WAIT="$TMPDIR_TEST/s23c-sig.wait"
make_curl_shim "$S23C_TO_SHIM" "tag"
make_curl_shim "$S23C_SIG_SHIM" "tag"
cat >"$S23C_TO_SHIM/mktemp" <<EOF
#!/bin/sh
case "\$*" in
*.gg-rel.XXXXXX*) : >"$S23C_TO_STAGE" ;;
esac
exec "$REAL_MKTEMP" "\$@"
EOF
cat >"$S23C_TO_SHIM/sleep" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "0.1" ]; then
	exit 1
fi
exit 0
EOF
cat >"$S23C_SIG_SHIM/sleep" <<EOF
#!/bin/sh
: >"$S23C_SIG_WAIT"
exec "$REAL_SLEEP" 1
EOF
chmod 755 "$S23C_TO_SHIM/mktemp" "$S23C_TO_SHIM/sleep" "$S23C_SIG_SHIM/sleep"

S23C_TO_OK=0
if ! PATH="$S23C_TO_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s23c-to" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
	GG_INSTALL_DIR="$S23C_BIN" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s23c-to.err" &&
	[ -f "$S23C_TO_STAGE" ] && grep -q 'timed out waiting for active install lock' "$TMPDIR_TEST/s23c-to.err" &&
	[ -z "$(find "$S23C_BIN" -maxdepth 1 -name '.gg-rel.*')" ] &&
	[ -d "$S23C_BIN/.grievousgreps-install.lock" ] &&
	[ "$(cat "$S23C_BIN/.grievousgreps-install.lock/pid")" = "999999" ] &&
	[ "$(cat "$S23C_BIN/.grievousgreps-install.lock/canary")" = "S23C_FOREIGN" ]; then
	S23C_TO_OK=1
fi

PATH="$S23C_SIG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s23c-sig" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
	GG_INSTALL_DIR="$S23C_BIN" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s23c-sig.err" &
S23C_SIG_PID=$!
si=0
while [ ! -f "$S23C_SIG_WAIT" ] && [ "$si" -lt 100 ]; do
	sleep 0.1
	si=$((si + 1))
done
S23C_WHILE_STAGE=""
if [ -f "$S23C_SIG_WAIT" ]; then
	S23C_WHILE_STAGE=$(find "$S23C_BIN" -maxdepth 1 -name '.gg-rel.*')
fi
kill -TERM "$S23C_SIG_PID" 2>/dev/null || true
S23C_SIG_RC=0
wait "$S23C_SIG_PID" || S23C_SIG_RC=$?
if [ "$S23C_TO_OK" -eq 1 ] && [ -n "$S23C_WHILE_STAGE" ] && [ "$S23C_SIG_RC" -ne 0 ] &&
	[ -z "$(find "$S23C_BIN" -maxdepth 1 -name '.gg-rel.*')" ] &&
	[ -d "$S23C_BIN/.grievousgreps-install.lock" ] &&
	[ "$(cat "$S23C_BIN/.grievousgreps-install.lock/pid")" = "999999" ] &&
	[ "$(cat "$S23C_BIN/.grievousgreps-install.lock/canary")" = "S23C_FOREIGN" ]; then
	pass "S23c timeout and SIGTERM whilst waiting on foreign lock remove waiter .gg-rel.* without disturbing foreign lock"
else
	fail "S23c foreign lock waiter leaked stage or disturbed foreign lock (to=$S23C_TO_OK while=$S23C_WHILE_STAGE rc=$S23C_SIG_RC): $(cat "$TMPDIR_TEST/s23c-to.err" "$TMPDIR_TEST/s23c-sig.err" 2>/dev/null || true)"
fi

# S25: process-group SIGTERM during mktemp inside $() does not kill outer $() or orphan .gg-rel.*
for s25_kind in sh dash bash-posix; do
	case "$s25_kind" in
	sh) s25_cmd="$REAL_SH" ;;
	dash)
		command -v dash >/dev/null 2>&1 || continue
		s25_cmd=$(command -v dash)
		;;
	bash-posix)
		command -v bash >/dev/null 2>&1 || continue
		s25_cmd=$(command -v bash)
		;;
	esac

	S25A_BIN="$TMPDIR_TEST/s25a-${s25_kind}-bin"
	mkdir -p "$S25A_BIN"
	S25A_HIT="$TMPDIR_TEST/s25a-${s25_kind}.hit"
	S25A_SHIM_DONE="$TMPDIR_TEST/s25a-${s25_kind}.done"
	S25A_STAGE_FILE="$TMPDIR_TEST/s25a-${s25_kind}.stage"
	S25A_SHIM="$SHIM_BASE/s25a-${s25_kind}"
	make_curl_shim "$S25A_SHIM" "tag"
	cat >"$S25A_SHIM/mktemp" <<EOF
#!/bin/sh
case "\$*" in
*.gg-rel.XXXXXX*)
	if [ ! -f "$S25A_HIT" ]; then
		: >"$S25A_HIT"
		s25_dir=\$("$REAL_MKTEMP" "\$@") || exit 1
		printf '%s\n' "\$s25_dir" >"$S25A_STAGE_FILE"
		kill -TERM 0
		"$REAL_SLEEP" 0.2
		printf '%s\n' "\$s25_dir"
		: >"$S25A_SHIM_DONE"
		exit 0
	fi
	;;
esac
exec "$REAL_MKTEMP" "\$@"
EOF
	chmod 755 "$S25A_SHIM/mktemp"

	s25a_rc=0
	if [ "$s25_kind" = "bash-posix" ]; then
		PATH="$S25A_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s25a-${s25_kind}" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
			GG_INSTALL_DIR="$S25A_BIN" "$RUN_NEW_SESSION" "$s25_cmd" --posix "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s25a-${s25_kind}.err" || s25a_rc=$?
	else
		PATH="$S25A_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s25a-${s25_kind}" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
			GG_INSTALL_DIR="$S25A_BIN" "$RUN_NEW_SESSION" "$s25_cmd" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s25a-${s25_kind}.err" || s25a_rc=$?
	fi
	s25a_stage=$(cat "$S25A_STAGE_FILE" 2>/dev/null || true)
	if [ "$s25a_rc" -ne 0 ] && [ -f "$S25A_HIT" ] && [ -f "$S25A_SHIM_DONE" ] &&
		[ -n "$s25a_stage" ] && [ ! -e "$s25a_stage" ] &&
		[ -z "$(find "$S25A_BIN" -maxdepth 1 \( -name '*.grievousgreps-install.lock*' -o -name '.gg-rel.*' \))" ]; then
		pass "S25a ($s25_kind) process-group SIGTERM during acquire_lock mktemp completes \$() and cleans .gg-rel.*"
	else
		fail "S25a ($s25_kind) process-group SIGTERM orphaned .gg-rel.* or failed (rc=$s25a_rc stage=$s25a_stage): $(cat "$TMPDIR_TEST/s25a-${s25_kind}.err" 2>/dev/null || true)"
	fi

	S25B_BIN="$TMPDIR_TEST/s25b-${s25_kind}-bin"
	mkdir -p "$S25B_BIN"
	S25B_HIT="$TMPDIR_TEST/s25b-${s25_kind}.hit"
	S25B_SHIM_DONE="$TMPDIR_TEST/s25b-${s25_kind}.done"
	S25B_STAGE1_FILE="$TMPDIR_TEST/s25b-${s25_kind}.stage1"
	S25B_STAGE2_FILE="$TMPDIR_TEST/s25b-${s25_kind}.stage2"
	S25B_MK_LOG="$TMPDIR_TEST/s25b-${s25_kind}.mklog"
	S25B_MV_HIT="$TMPDIR_TEST/s25b-${s25_kind}.mv"
	S25B_SHIM="$SHIM_BASE/s25b-${s25_kind}"
	make_curl_shim "$S25B_SHIM" "tag"
	cat >"$S25B_SHIM/mktemp" <<EOF
#!/bin/sh
case "\$*" in
*.gg-rel.XXXXXX*)
	printf '1\n' >>"$S25B_MK_LOG"
	if [ ! -f "$S25B_STAGE1_FILE" ]; then
		s25_d1=\$("$REAL_MKTEMP" "\$@") || exit 1
		printf '%s\n' "\$s25_d1" >"$S25B_STAGE1_FILE"
		printf '%s\n' "\$s25_d1"
		exit 0
	fi
	if [ ! -f "$S25B_HIT" ]; then
		: >"$S25B_HIT"
		s25_d2=\$("$REAL_MKTEMP" "\$@") || exit 1
		printf '%s\n' "\$s25_d2" >"$S25B_STAGE2_FILE"
		kill -TERM 0
		"$REAL_SLEEP" 0.2
		printf '%s\n' "\$s25_d2"
		: >"$S25B_SHIM_DONE"
		exit 0
	fi
	;;
esac
exec "$REAL_MKTEMP" "\$@"
EOF
	cat >"$S25B_SHIM/mv" <<EOF
#!/bin/sh
"$REAL_MV" "\$@"
rc=\$?
case "\$*" in
*.trail.new*)
	if [ "\$rc" -eq 0 ] && [ ! -f "$S25B_MV_HIT" ]; then
		: >"$S25B_MV_HIT"
		s25_old_stage=\$(cat "$S25B_STAGE1_FILE" 2>/dev/null || true)
		if [ -n "\$s25_old_stage" ]; then
			"$REAL_RM" -rf -- "\$s25_old_stage"
		fi
	fi
	;;
esac
exit "\$rc"
EOF
	chmod 755 "$S25B_SHIM/mktemp" "$S25B_SHIM/mv"

	s25b_rc=0
	if [ "$s25_kind" = "bash-posix" ]; then
		PATH="$S25B_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s25b-${s25_kind}" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
			GG_INSTALL_DIR="$S25B_BIN" "$RUN_NEW_SESSION" "$s25_cmd" --posix "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s25b-${s25_kind}.err" || s25b_rc=$?
	else
		PATH="$S25B_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s25b-${s25_kind}" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
			GG_INSTALL_DIR="$S25B_BIN" "$RUN_NEW_SESSION" "$s25_cmd" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s25b-${s25_kind}.err" || s25b_rc=$?
	fi
	s25b_stage2=$(cat "$S25B_STAGE2_FILE" 2>/dev/null || true)
	if [ "$s25b_rc" -ne 0 ] && [ -f "$S25B_HIT" ] && [ -f "$S25B_SHIM_DONE" ] && [ -f "$S25B_MV_HIT" ] &&
		[ -f "$S25B_MK_LOG" ] && [ "$(wc -l <"$S25B_MK_LOG")" -eq 2 ] &&
		[ -n "$s25b_stage2" ] && [ ! -e "$s25b_stage2" ] &&
		[ -z "$(find "$S25B_BIN" -maxdepth 1 \( -name '*.grievousgreps-install.lock*' -o -name '.gg-rel.*' \))" ]; then
		pass "S25b ($s25_kind) process-group SIGTERM during detach_and_remove_lock mktemp completes \$() and cleans .gg-rel.*"
	else
		fail "S25b ($s25_kind) process-group SIGTERM orphaned .gg-rel.* or failed (rc=$s25b_rc stage2=$s25b_stage2): $(cat "$TMPDIR_TEST/s25b-${s25_kind}.err" 2>/dev/null || true)"
	fi
done

# S13: refuse directory, directory symlink and FIFO destinations without blocking or mutating external dirs; preserve broken symlinks
S13A_BIN="$TMPDIR_TEST/s13a-bin"
S13A_EXT="$TMPDIR_TEST/s13a-ext"
mkdir -p "$S13A_BIN" "$S13A_EXT"
printf 'S13A_OLD_TRAIL\n' >"$S13A_BIN/trail"
printf 'S13A_OLD_GRAFT\n' >"$S13A_BIN/graft"
chmod 755 "$S13A_BIN/trail" "$S13A_BIN/graft"
printf 'S13A_CANARY\n' >"$S13A_EXT/canary"
ln -s "$S13A_EXT" "$S13A_BIN/gg-index"
if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s13a" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
	GG_INSTALL_DIR="$S13A_BIN" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s13a.err"; then
	fail "S13a symlink-to-directory at gg-index should have failed"
elif grep -qi 'directory' "$TMPDIR_TEST/s13a.err" &&
	[ -L "$S13A_BIN/gg-index" ] &&
	[ "$(cat "$S13A_EXT/canary")" = "S13A_CANARY" ] &&
	[ -z "$(find "$S13A_EXT" -mindepth 1 ! -name 'canary')" ] &&
	[ "$(cat "$S13A_BIN/trail")" = "S13A_OLD_TRAIL" ] &&
	[ "$(cat "$S13A_BIN/graft")" = "S13A_OLD_GRAFT" ] &&
	[ ! -e "$S13A_BIN/.trail.new" ] && [ ! -e "$S13A_BIN/.trail.old" ] &&
	[ ! -e "$S13A_BIN/.gg-index.new" ] && [ ! -e "$S13A_BIN/.grievousgreps-install.lock" ]; then
	pass "S13a refuses symlink-to-directory destination without modifying external dir or binaries"
else
	fail "S13a symlink-to-directory refusal failed or modified target: $(cat "$TMPDIR_TEST/s13a.err")"
fi

S13B_BIN="$TMPDIR_TEST/s13b-bin"
S13B_APP="$TMPDIR_TEST/s13b-app"
mkdir -p "$S13B_BIN/trail" "$S13B_APP"
printf 'S13B_KEEP\n' >"$S13B_BIN/trail/keep"
printf 'S13B_OLD_GRAFT\n' >"$S13B_BIN/graft"
chmod 755 "$S13B_BIN/graft"
printf 'S13B_OLD_BUNDLE\n' >"$S13B_APP/marker"
if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s13b" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S13B_BIN" GG_APP_DIR="$S13B_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s13b.err"; then
	fail "S13b directory destination at trail should have failed"
elif grep -qi 'directory' "$TMPDIR_TEST/s13b.err" &&
	[ -d "$S13B_BIN/trail" ] && [ "$(cat "$S13B_BIN/trail/keep")" = "S13B_KEEP" ] &&
	[ "$(cat "$S13B_BIN/graft")" = "S13B_OLD_GRAFT" ] &&
	[ "$(cat "$S13B_APP/marker")" = "S13B_OLD_BUNDLE" ] &&
	[ ! -e "$S13B_BIN/.trail.new" ] && [ ! -e "$S13B_BIN/.grievousgreps-install.lock" ] &&
	[ ! -e "$TMPDIR_TEST/.s13b-app.grievousgreps-install.lock" ] &&
	[ -z "$(find "$TMPDIR_TEST" -maxdepth 1 \( -name 's13b-app.new.*' -o -name 's13b-app.old.*' \))" ]; then
	pass "S13b refuses real directory destination before moving bundle"
else
	fail "S13b directory destination refusal leaked or mutated bundle: $(cat "$TMPDIR_TEST/s13b.err")"
fi

S13C_BIN="$TMPDIR_TEST/s13c-bin"
S13C_WBIN="$TMPDIR_TEST/s13c-wbin"
S13C_WAPP="$TMPDIR_TEST/s13c-wapp"
mkdir -p "$S13C_BIN" "$S13C_WBIN" "$S13C_WAPP"
printf 'S13C_OLD_TRAIL\n' >"$S13C_BIN/trail"
printf 'S13C_OLD_GRAFT\n' >"$S13C_BIN/graft"
chmod 755 "$S13C_BIN/trail" "$S13C_BIN/graft"
mkfifo "$S13C_BIN/gg-index"
mkfifo "$S13C_WBIN/trail"
printf 'S13C_OLD_BUNDLE\n' >"$S13C_WAPP/marker"
s13c_rc=0
PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s13c" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
	GG_INSTALL_DIR="$S13C_BIN" python3 -c 'import subprocess, sys
try:
    sys.exit(subprocess.run(sys.argv[1:], timeout=15).returncode)
except subprocess.TimeoutExpired:
    sys.exit(124)' "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s13c.err" || s13c_rc=$?
s13c_wrc=0
PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s13cw" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S13C_WBIN" GG_APP_DIR="$S13C_WAPP" python3 -c 'import subprocess, sys
try:
    sys.exit(subprocess.run(sys.argv[1:], timeout=15).returncode)
except subprocess.TimeoutExpired:
    sys.exit(124)' "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s13cw.err" || s13c_wrc=$?
if [ "$s13c_rc" -ne 0 ] && [ "$s13c_rc" -ne 124 ] &&
	[ "$s13c_wrc" -ne 0 ] && [ "$s13c_wrc" -ne 124 ] &&
	grep -qi 'FIFO' "$TMPDIR_TEST/s13c.err" && grep -qi 'FIFO' "$TMPDIR_TEST/s13cw.err" &&
	[ -p "$S13C_BIN/gg-index" ] && [ -p "$S13C_WBIN/trail" ] &&
	[ "$(cat "$S13C_BIN/trail")" = "S13C_OLD_TRAIL" ] && [ "$(cat "$S13C_WAPP/marker")" = "S13C_OLD_BUNDLE" ] &&
	[ ! -e "$S13C_BIN/.trail.new" ] && [ ! -e "$S13C_BIN/.grievousgreps-install.lock" ] &&
	[ ! -e "$S13C_WBIN/.grievousgreps-install.lock" ]; then
	pass "S13c refuses FIFO destinations promptly without blocking or modifying bundle/binaries"
else
	fail "S13c FIFO refusal failed or timed out (rc=$s13c_rc wrc=$s13c_wrc): $(cat "$TMPDIR_TEST/s13c.err" "$TMPDIR_TEST/s13cw.err")"
fi

S13D_BIN="$TMPDIR_TEST/s13d-bin"
mkdir -p "$S13D_BIN"
ln -s "$TMPDIR_TEST/s13d-missing-target" "$S13D_BIN/gg-index"
if PATH="$CURL_TAG_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s13d" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bin" \
	GG_INSTALL_DIR="$S13D_BIN" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s13d.err" &&
	[ ! -L "$S13D_BIN/gg-index" ] && [ "$("$S13D_BIN/gg-index" --version)" = "gg-index 0.1.0" ]; then
	pass "S13d replaces broken symlink destination cleanly"
else
	fail "S13d broken symlink replacement failed: $(cat "$TMPDIR_TEST/s13d.err")"
fi

# S13e (I2): directory created at graft AFTER stage_bins() succeeds and BEFORE swap_bins() runs aborts and rolls back APP_DIR
S13E_BIN="$TMPDIR_TEST/s13e-bin"
S13E_APP="$TMPDIR_TEST/s13e-app"
mkdir -p "$S13E_BIN" "$S13E_APP"
printf 'S13E_OLD_TRAIL\n' >"$S13E_BIN/trail"
printf 'S13E_OLD_GRAFT\n' >"$S13E_BIN/graft"
chmod 755 "$S13E_BIN/trail" "$S13E_BIN/graft"
printf 'S13E_OLD_BUNDLE\n' >"$S13E_APP/marker"
S13E_HIT="$TMPDIR_TEST/s13e.hit"
MV_S13E_SHIM="$SHIM_BASE/mv-s13e"
make_curl_shim "$MV_S13E_SHIM" "tag"
cat >"$MV_S13E_SHIM/mv" <<EOF
#!/bin/sh
"$REAL_MV" "\$@"
rc=\$?
if [ "\${1:-}" = "-f" ] && [ "\${2:-}" = "--" ]; then
	case "\${3:-}" in
	*s13e-app.new.*)
		if [ "\$rc" -eq 0 ] && [ ! -f "$S13E_HIT" ]; then
			: >"$S13E_HIT"
			"$REAL_RM" -f -- "$S13E_BIN/graft"
			"$REAL_MKDIR" -p -- "$S13E_BIN/graft"
			printf 'S13E_DIR_KEEP\n' >"$S13E_BIN/graft/keep"
		fi
		;;
	esac
fi
exit "\$rc"
EOF
chmod 755 "$MV_S13E_SHIM/mv"

if PATH="$MV_S13E_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s13e" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S13E_BIN" GG_APP_DIR="$S13E_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s13e.err"; then
	fail "S13e mid-flight directory at graft should have failed in swap_bins"
elif [ -f "$S13E_HIT" ] && grep -qi 'directory' "$TMPDIR_TEST/s13e.err" &&
	[ -d "$S13E_BIN/graft" ] && [ "$(cat "$S13E_BIN/graft/keep")" = "S13E_DIR_KEEP" ] &&
	[ "$(cat "$S13E_BIN/trail")" = "S13E_OLD_TRAIL" ] &&
	[ "$(cat "$S13E_APP/marker")" = "S13E_OLD_BUNDLE" ] && [ ! -e "$S13E_APP/dist" ] &&
	[ ! -e "$S13E_BIN/.trail.new" ] && [ ! -e "$S13E_BIN/.graft.new" ] &&
	[ ! -e "$S13E_BIN/.trail.old" ] && [ ! -e "$S13E_BIN/.graft.old" ] &&
	[ ! -e "$S13E_BIN/.grievousgreps-install.lock" ] &&
	[ ! -e "$TMPDIR_TEST/.s13e-app.grievousgreps-install.lock" ] &&
	[ -z "$(find "$TMPDIR_TEST" -maxdepth 1 \( -name 's13e-app.new.*' -o -name 's13e-app.old.*' \))" ]; then
	pass "S13e swap_bins check_bin_targets aborts mid-flight directory target and rolls back bundle cleanly"
else
	fail "S13e swap_bins mid-flight directory rollback failed: $(cat "$TMPDIR_TEST/s13e.err")"
fi

# S14: stale OLD_APP + pre-staging rm failure must not reconcile stale backup over live APP_DIR
S14_BIN="$TMPDIR_TEST/s14-bin"
S14_APP="$TMPDIR_TEST/s14-app"
mkdir -p "$S14_BIN" "$S14_APP"
printf 'S14_LIVE_BUNDLE\n' >"$S14_APP/marker"
printf 'S14_LIVE_TRAIL\n' >"$S14_BIN/trail"
printf 'S14_LIVE_GRAFT\n' >"$S14_BIN/graft"
chmod 755 "$S14_BIN/trail" "$S14_BIN/graft"
S14_HIT="$TMPDIR_TEST/s14.hit"
RM_S14_SHIM="$SHIM_BASE/rm-s14"
make_curl_shim "$RM_S14_SHIM" "tag"
cat >"$RM_S14_SHIM/rm" <<EOF
#!/bin/sh
case "\$*" in
*s14-app.old.*)
	if [ ! -f "$S14_HIT" ]; then
		: >"$S14_HIT"
		exit 1
	fi
	;;
esac
exec "$REAL_RM" "\$@"
EOF
chmod 755 "$RM_S14_SHIM/rm"

S14_RUNNER="$TMPDIR_TEST/s14-runner"
cat >"$S14_RUNNER" <<'EOF'
#!/bin/sh
mkdir -p "$1.old.$$"
printf 'S14_STALE_BUNDLE\n' >"$1.old.$$/marker"
exec "$2" "$3"
EOF
chmod 755 "$S14_RUNNER"

if PATH="$RM_S14_SHIM:$PATH" HOME="$TMPDIR_TEST/home-s14" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-bundle" \
	GG_INSTALL_DIR="$S14_BIN" GG_APP_DIR="$S14_APP" \
	"$S14_RUNNER" "$S14_APP" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/s14.err"; then
	fail "S14 pre-staging rm failure should have exited non-zero"
elif [ -f "$S14_HIT" ] && [ "$(cat "$S14_APP/marker")" = "S14_LIVE_BUNDLE" ] &&
	[ "$(cat "$S14_BIN/trail")" = "S14_LIVE_TRAIL" ] && [ "$(cat "$S14_BIN/graft")" = "S14_LIVE_GRAFT" ] &&
	[ ! -e "$S14_BIN/.grievousgreps-install.lock" ] && [ ! -e "$TMPDIR_TEST/.s14-app.grievousgreps-install.lock" ] &&
	[ -z "$(find "$TMPDIR_TEST" -maxdepth 1 \( -name 's14-app.new.*' -o -name 's14-app.old.*' \))" ]; then
	pass "S14 stale OLD_APP with failing pre-staging rm preserves live APP_DIR"
else
	fail "S14 stale OLD_APP reconciliation damaged live APP_DIR or leaked state: $(cat "$TMPDIR_TEST/s14.err")"
fi

echo "==> OS & architecture detection checks"

test_uname_case() {
	label="$1"
	sys_val="$2"
	mach_val="$3"
	needle="$4"
	u_shim="$SHIM_BASE/uname-${label}"
	make_curl_shim "$u_shim" "tag"
	cat >"$u_shim/uname" <<EOF
#!/bin/sh
case "\${1:-}" in
-s) echo "$sys_val" ;;
-m) echo "$mach_val" ;;
*) exec "$REAL_UNAME" "\$@" ;;
esac
EOF
	chmod 755 "$u_shim/uname"
	u_out="$TMPDIR_TEST/uname-out-${label}"
	u_err="$TMPDIR_TEST/uname-${label}.err"
	if PATH="$u_shim:$PATH" HOME="$TMPDIR_TEST/home-u" GG_DOWNLOAD_URL="https://mock.gg.invalid/rel-other" GG_INSTALL_DIR="$u_out" \
		"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$u_err"; then
		fail "$label unexpectedly succeeded"
	elif grep -q "$needle" "$u_err" && [ ! -e "$u_out" ]; then
		pass "$label"
	else
		fail "$label unexpected error: $(cat "$u_err")"
	fi
}

test_uname_case "win-mingw" "MINGW64_NT-10.0" "x86_64" "on Windows install from git"
test_uname_case "freebsd" "FreeBSD" "amd64" "unsupported operating system: FreeBSD"
test_uname_case "riscv64" "Linux" "riscv64" "unsupported architecture: riscv64"
test_uname_case "darwin-arm64-lookup" "Darwin" "arm64" "grievousgreps-aarch64-apple-darwin.tar.gz"
test_uname_case "darwin-amd64-lookup" "Darwin" "amd64" "grievousgreps-x86_64-apple-darwin.tar.gz"
test_uname_case "linux-amd64-lookup" "Linux" "amd64" "grievousgreps-x86_64-unknown-linux-musl.tar.gz"

echo "==> Source fallback & Git config/protocol isolation"

CURL_EMPTY_SHIM="$SHIM_BASE/curl-empty"
make_curl_shim "$CURL_EMPTY_SHIM" "empty"

SRC_ORIGIN="$TMPDIR_TEST/src-origin"
mkdir -p "$SRC_ORIGIN/bin"
cat >"$SRC_ORIGIN/package.json" <<'EOF'
{"name":"@yungsnat/grievousgreps","version":"0.28.0+gg","scripts":{"build":"mkdir -p dist/bin && cp bin/trail.js bin/graft.js dist/bin/"}}
EOF
cat >"$SRC_ORIGIN/bin/trail.js" <<'EOF'
console.log("trail 0.28.0+gg.source");
EOF
cat >"$SRC_ORIGIN/bin/graft.js" <<'EOF'
console.log("graft 0.28.0+gg.source");
EOF

git -C "$SRC_ORIGIN" init -q
git -C "$SRC_ORIGIN" config user.name "Test"
git -C "$SRC_ORIGIN" config user.email "test@example.invalid"
git -C "$SRC_ORIGIN" add -A
git -C "$SRC_ORIGIN" -c commit.gpgsign=false commit -q -m "seed"
git clone --bare -q "$SRC_ORIGIN" "$FIXTURES/src-origin.git"

SRC_BAD_GRAFT="$TMPDIR_TEST/src-bad-graft"
mkdir -p "$SRC_BAD_GRAFT/bin"
cp "$SRC_ORIGIN/package.json" "$SRC_BAD_GRAFT/package.json"
cp "$SRC_ORIGIN/bin/trail.js" "$SRC_BAD_GRAFT/bin/trail.js"
printf 'process.exit(1);\n' >"$SRC_BAD_GRAFT/bin/graft.js"
git -C "$SRC_BAD_GRAFT" init -q
git -C "$SRC_BAD_GRAFT" config user.name "Test"
git -C "$SRC_BAD_GRAFT" config user.email "test@example.invalid"
git -C "$SRC_BAD_GRAFT" add -A
git -C "$SRC_BAD_GRAFT" -c commit.gpgsign=false commit -q -m "seed"

# Stub git + npm ci --ignore-scripts + npm run build for offline tests (no insteadOf bypass)
STUB_TOOLS="$SHIM_BASE/src-tools"
make_curl_shim "$STUB_TOOLS" "empty"
make_git_shim() {
	shim_dir="$1"
	src_repo="$2"
	cat >"$shim_dir/git" <<EOF
#!/bin/sh
[ "\${1:-}" = "-c" ] && [ "\${2:-}" = "http.sslVerify=true" ] && [ "\${3:-}" = "clone" ] || {
	echo "git shim expected -c http.sslVerify=true clone, got: \$*" >&2
	exit 1
}
[ "\${GIT_CONFIG_GLOBAL:-}" = "/dev/null" ] || { echo "GIT_CONFIG_GLOBAL not isolated" >&2; exit 2; }
[ "\${GIT_CONFIG_SYSTEM:-}" = "/dev/null" ] || { echo "GIT_CONFIG_SYSTEM not isolated" >&2; exit 2; }
[ "\${GIT_CONFIG_NOSYSTEM:-}" = "1" ] || { echo "GIT_CONFIG_NOSYSTEM not isolated" >&2; exit 2; }
[ "\${GIT_CONFIG_COUNT:-}" = "0" ] || { echo "GIT_CONFIG_COUNT not isolated" >&2; exit 2; }
[ "\${GIT_CONFIG_PARAMETERS+set}" = "set" ] && [ -z "\$GIT_CONFIG_PARAMETERS" ] || { echo "GIT_CONFIG_PARAMETERS not isolated" >&2; exit 2; }
[ -z "\${GIT_SSL_NO_VERIFY+set}" ] || { echo "GIT_SSL_NO_VERIFY was not unset" >&2; exit 2; }
[ "\${GIT_TERMINAL_PROMPT:-}" = "0" ] || { echo "GIT_TERMINAL_PROMPT not 0" >&2; exit 2; }
[ "\${GIT_ALLOW_PROTOCOL:-}" = "https" ] || { echo "GIT_ALLOW_PROTOCOL not https" >&2; exit 2; }
dest=""
for arg in "\$@"; do
	dest="\$arg"
done
GIT_ALLOW_PROTOCOL=file exec "$REAL_GIT" clone --depth 1 "$src_repo" "\$dest"
EOF
	chmod 755 "$shim_dir/git"
}
make_npm_shim() {
	shim_dir="$1"
	cat >"$shim_dir/npm" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "ci" ]; then
	case " $* " in
	*" --ignore-scripts "*)
		touch .ci-done
		exit 0
		;;
	esac
	exit 1
fi
if [ "${1:-}" = "run" ] && [ "${2:-}" = "build" ] && [ -f .ci-done ]; then
	mkdir -p dist/bin
	cp bin/trail.js bin/graft.js dist/bin/
	exit 0
fi
# npm run build:native: a stand-in gg-docs reporting the built trail's version (GG_TEST_NATIVE=fail or stale breaks it)
if [ "${1:-}" = "run" ] && [ "${2:-}" = "build:native" ] && [ -f dist/bin/trail.js ]; then
	[ "${GG_TEST_NATIVE:-}" != "fail" ] || exit 1
	ver=$(node dist/bin/trail.js --version)
	[ "${GG_TEST_NATIVE:-}" != "stale" ] || ver="0.0.0"
	printf '#!/bin/sh\necho "gg-docs %s"\n' "$ver" >bin/gg-docs
	chmod 755 bin/gg-docs
	exit 0
fi
exit 1
EOF
	chmod 755 "$shim_dir/npm"
}
make_git_shim "$STUB_TOOLS" "$SRC_ORIGIN"
make_npm_shim "$STUB_TOOLS"

# With --release-only, no published release must fail closed
if PATH="$STUB_TOOLS:$PATH" HOME="$TMPDIR_TEST/home-src" GG_INSTALL_DIR="$TMPDIR_TEST/relonly-bin" \
	"$REAL_SH" "$INSTALL_SH" --release-only >/dev/null 2>"$TMPDIR_TEST/relonly.err"; then
	fail "--release-only should fail when GitHub returns 0 releases"
elif grep -q 'no published GitHub release' "$TMPDIR_TEST/relonly.err" && [ ! -e "$TMPDIR_TEST/relonly-bin" ]; then
	pass "--release-only refuses fallback when no release is published"
else
	fail "--release-only unexpected error: $(cat "$TMPDIR_TEST/relonly.err")"
fi

# Without --release-only, empty releases/latest falls back to source build cleanly
SRC_BIN="$TMPDIR_TEST/src-bin"
SRC_APP="$TMPDIR_TEST/src-app"
if PATH="$STUB_TOOLS:$PATH" HOME="$TMPDIR_TEST/home-src" \
	GG_INSTALL_DIR="$SRC_BIN" GG_APP_DIR="$SRC_APP" \
	"$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/src.err" &&
	grep -q 'falling back to source install' "$TMPDIR_TEST/src.err" &&
	[ "$("$SRC_BIN/trail" --version)" = "trail 0.28.0+gg.source" ] &&
	[ "$("$SRC_BIN/graft" --version)" = "graft 0.28.0+gg.source" ]; then
	pass "0-release Location falls back cleanly to isolated git shim + npm build"
else
	fail "source fallback failed: $(cat "$TMPDIR_TEST/src.err")"
fi

# API 404 fallback in offline api.github.com mock (--release-only rejects, auto falls back)
STUB_API404="$SHIM_BASE/src-api404"
make_curl_shim "$STUB_API404" "api-404"
make_git_shim "$STUB_API404" "$SRC_ORIGIN"
make_npm_shim "$STUB_API404"
if PATH="$STUB_API404:$PATH" HOME="$TMPDIR_TEST/home-api404" GG_INSTALL_DIR="$TMPDIR_TEST/api404-relonly" \
	"$REAL_SH" "$INSTALL_SH" --release-only >/dev/null 2>"$TMPDIR_TEST/api404-relonly.err"; then
	fail "--release-only should fail when api.github.com returns 404"
elif grep -q 'no published GitHub release' "$TMPDIR_TEST/api404-relonly.err" &&
	PATH="$STUB_API404:$PATH" HOME="$TMPDIR_TEST/home-api404" GG_INSTALL_DIR="$TMPDIR_TEST/api404-bin" \
	GG_APP_DIR="$TMPDIR_TEST/api404-app" "$REAL_SH" "$INSTALL_SH" >/dev/null 2>"$TMPDIR_TEST/api404-auto.err" &&
	[ "$("$TMPDIR_TEST/api404-bin/trail" --version)" = "trail 0.28.0+gg.source" ]; then
	pass "api.github.com 404 fails closed with --release-only and falls back to source in auto mode"
else
	fail "api.github.com 404 fallback failed: $(cat "$TMPDIR_TEST/api404-auto.err")"
fi

# Failing built graft.js smoke test refuses before install
STUB_BAD_GRAFT="$SHIM_BASE/src-bad-graft"
make_curl_shim "$STUB_BAD_GRAFT" "empty"
make_git_shim "$STUB_BAD_GRAFT" "$SRC_BAD_GRAFT"
make_npm_shim "$STUB_BAD_GRAFT"
if PATH="$STUB_BAD_GRAFT:$PATH" HOME="$TMPDIR_TEST/home-bad-graft" GG_INSTALL_DIR="$TMPDIR_TEST/bad-src-graft-bin" \
	GG_APP_DIR="$TMPDIR_TEST/bad-src-graft-app" "$REAL_SH" "$INSTALL_SH" --from-source >/dev/null 2>"$TMPDIR_TEST/bad-src-graft.err"; then
	fail "failing built graft.js succeeded unexpectedly"
elif grep -q 'built graft failed --version smoke check' "$TMPDIR_TEST/bad-src-graft.err" &&
	[ ! -e "$TMPDIR_TEST/bad-src-graft-bin" ] && [ ! -e "$TMPDIR_TEST/bad-src-graft-app" ]; then
	pass "built graft.js failing smoke check refuses before install"
else
	fail "built graft.js error or target leak: $(cat "$TMPDIR_TEST/bad-src-graft.err")"
fi

# Adversarial real-git S2: url.*.insteadOf rewrite to file:// must be ignored before build runs
S2_CANARY="$SHIM_BASE/s2-canary"
mkdir -p "$S2_CANARY"
S2_NPM_HIT="$TMPDIR_TEST/s2-npm.hit"
cat >"$S2_CANARY/npm" <<EOF
#!/bin/sh
: >"$S2_NPM_HIT"
exit 0
EOF
chmod 755 "$S2_CANARY/npm"
INSTEAD_HOME="$TMPDIR_TEST/home-insteadof"
mkdir -p "$INSTEAD_HOME"
cat >"$INSTEAD_HOME/.gitconfig" <<EOF
[url "file://${SRC_ORIGIN}"]
	insteadOf = https://127.0.0.1:9/GrievousGreps.git
EOF
if GIT_CONFIG_COUNT=1 \
	GIT_CONFIG_KEY_0="url.file://${SRC_ORIGIN}.insteadOf" \
	GIT_CONFIG_VALUE_0="https://127.0.0.1:9/GrievousGreps.git" \
	PATH="$S2_CANARY:$PATH" HOME="$INSTEAD_HOME" \
	GG_REPO_URL="https://127.0.0.1:9/GrievousGreps.git" \
	GG_INSTALL_DIR="$TMPDIR_TEST/s2-bin" GG_APP_DIR="$TMPDIR_TEST/s2-app" \
	"$REAL_SH" "$INSTALL_SH" --from-source >/dev/null 2>"$TMPDIR_TEST/s2-insteadof.err"; then
	fail "url.*.insteadOf -> file:// bypassed Git config isolation"
elif [ ! -e "$S2_NPM_HIT" ] && [ ! -e "$TMPDIR_TEST/s2-bin" ] && [ ! -e "$TMPDIR_TEST/s2-app" ]; then
	pass "Git config isolation blocks url.*.insteadOf -> file:// before build"
else
	fail "url.*.insteadOf -> file:// reached build or wrote target"
fi

rm -f "$S2_NPM_HIT"
if GIT_CONFIG_PARAMETERS="'url.https://attacker.example/.insteadOf=https://127.0.0.1:9/' 'url.file://${SRC_ORIGIN}.insteadOf=https://127.0.0.1:9/GrievousGreps.git'" \
	PATH="$S2_CANARY:$PATH" HOME="$INSTEAD_HOME" \
	GG_REPO_URL="https://127.0.0.1:9/GrievousGreps.git" \
	GG_INSTALL_DIR="$TMPDIR_TEST/s2-params-bin" GG_APP_DIR="$TMPDIR_TEST/s2-params-app" \
	"$REAL_SH" "$INSTALL_SH" --from-source >/dev/null 2>"$TMPDIR_TEST/s2-params.err"; then
	fail "GIT_CONFIG_PARAMETERS url.*.insteadOf bypassed Git config isolation"
elif grep -q '127\.0\.0\.1' "$TMPDIR_TEST/s2-params.err" &&
	! grep -qi 'attacker\.example' "$TMPDIR_TEST/s2-params.err" &&
	[ ! -e "$S2_NPM_HIT" ] && [ ! -e "$TMPDIR_TEST/s2-params-bin" ] && [ ! -e "$TMPDIR_TEST/s2-params-app" ]; then
	pass "real git ignores inherited GIT_CONFIG_PARAMETERS url.*.insteadOf"
else
	fail "GIT_CONFIG_PARAMETERS altered git clone target: $(cat "$TMPDIR_TEST/s2-params.err")"
fi

if [ -n "$TLS_PORT" ]; then
	REAL_GIT_NPM="$SHIM_BASE/real-git-npm"
	mkdir -p "$REAL_GIT_NPM"
	make_npm_shim "$REAL_GIT_NPM"
	TLS_SRC_BIN="$TMPDIR_TEST/tls-src-bin"
	TLS_SRC_APP="$TMPDIR_TEST/tls-src-app"
	if GIT_CONFIG_PARAMETERS="'url.https://attacker.example/.insteadOf=https://github.com/' 'url.https://attacker.example/.insteadOf=https://127.0.0.1:${TLS_PORT}/'" \
		PATH="$REAL_GIT_NPM:$PATH" HOME="$INSTEAD_HOME" GIT_SSL_CAINFO="$TLS_CERT" \
		GG_REPO_URL="https://127.0.0.1:${TLS_PORT}/src-origin.git" \
		GG_INSTALL_DIR="$TLS_SRC_BIN" GG_APP_DIR="$TLS_SRC_APP" \
		"$REAL_SH" "$INSTALL_SH" --from-source >/dev/null 2>"$TMPDIR_TEST/tls-src.err" &&
		[ "$("$TLS_SRC_BIN/trail" --version)" = "trail 0.28.0+gg.source" ] &&
		[ "$("$TLS_SRC_BIN/graft" --version)" = "graft 0.28.0+gg.source" ]; then
		pass "real git ignores GIT_CONFIG_PARAMETERS during loopback HTTPS clone"
	else
		fail "loopback HTTPS real-git clone failed under GIT_CONFIG_PARAMETERS: $(cat "$TMPDIR_TEST/tls-src.err")"
	fi
fi

if [ -n "$TLS_PORT" ]; then
	rm -f "$S2_NPM_HIT"
	if (unset CURL_CA_BUNDLE SSL_CERT_FILE SSL_CERT_DIR GIT_SSL_CAINFO GIT_SSL_CAPATH &&
		GIT_SSL_NO_VERIFY=true PATH="$S2_CANARY:$PATH" HOME="$INSTEAD_HOME" \
			GG_REPO_URL="https://127.0.0.1:${TLS_PORT}/src-origin.git" \
			GG_INSTALL_DIR="$TMPDIR_TEST/s1-noverify-bin" GG_APP_DIR="$TMPDIR_TEST/s1-noverify-app" \
			"$REAL_SH" "$INSTALL_SH" --from-source >/dev/null 2>"$TMPDIR_TEST/s1-noverify.err"); then
		fail "GIT_SSL_NO_VERIFY=true bypassed TLS certificate verification for git clone"
	elif [ ! -e "$S2_NPM_HIT" ] && [ ! -e "$TMPDIR_TEST/s1-noverify-bin" ] && [ ! -e "$TMPDIR_TEST/s1-noverify-app" ]; then
		pass "GIT_SSL_NO_VERIFY=true refused against untrusted loopback HTTPS before npm runs"
	else
		fail "GIT_SSL_NO_VERIFY=true reached build or wrote target: $(cat "$TMPDIR_TEST/s1-noverify.err")"
	fi

	rm -f "$DOWNGRADE_HIT" "$S2_NPM_HIT"
	if PATH="$S2_CANARY:$PATH" HOME="$INSTEAD_HOME" CURL_CA_BUNDLE="$TLS_CERT" SSL_CERT_FILE="$TLS_CERT" GIT_SSL_CAINFO="$TLS_CERT" \
		GG_REPO_URL="https://127.0.0.1:${TLS_PORT}/git-downgrade.git" \
		GG_INSTALL_DIR="$TMPDIR_TEST/s2-redir-bin" GG_APP_DIR="$TMPDIR_TEST/s2-redir-app" \
		"$REAL_SH" "$INSTALL_SH" --from-source >/dev/null 2>"$TMPDIR_TEST/s2-redir.err"; then
		fail "Git HTTPS->HTTP redirect succeeded despite GIT_ALLOW_PROTOCOL=https"
	elif [ ! -e "$DOWNGRADE_HIT" ] && [ ! -e "$S2_NPM_HIT" ] && [ ! -e "$TMPDIR_TEST/s2-redir-bin" ]; then
		pass "GIT_ALLOW_PROTOCOL=https blocks HTTPS->HTTP git clone redirect before build"
	else
		fail "Git HTTPS->HTTP redirect hit HTTP endpoint or ran build: $(cat "$TMPDIR_TEST/s2-redir.err")"
	fi
fi

# Explicit --from-source re-installs cleanly over existing app + wrappers
if PATH="$STUB_TOOLS:$PATH" HOME="$TMPDIR_TEST/home-src" \
	GG_INSTALL_DIR="$SRC_BIN" GG_APP_DIR="$SRC_APP" \
	"$REAL_SH" "$INSTALL_SH" --from-source >/dev/null 2>&1 &&
	[ "$("$SRC_BIN/trail" --version)" = "trail 0.28.0+gg.source" ]; then
	pass "--from-source replaces existing source bundle cleanly"
else
	fail "--from-source reinstall failed"
fi

# With cargo, a source install builds the gg-* binaries and checks them as a release's are; without, it warns
make_cargo_shim() {
	printf '#!/bin/sh\nexit %s\n' "$2" >"$1/cargo"
	chmod 755 "$1/cargo"
}
STUB_CARGO="$SHIM_BASE/src-cargo"
STUB_NOCARGO="$SHIM_BASE/src-nocargo"
mkdir -p "$STUB_CARGO" "$STUB_NOCARGO"
for stub in "$STUB_CARGO" "$STUB_NOCARGO"; do
	make_git_shim "$stub" "$SRC_ORIGIN"
	make_npm_shim "$stub"
done
make_cargo_shim "$STUB_CARGO" 0
make_cargo_shim "$STUB_NOCARGO" 1
if PATH="$STUB_CARGO:$PATH" HOME="$TMPDIR_TEST/home-native-src" GG_INSTALL_DIR="$TMPDIR_TEST/native-src-bin" \
	GG_APP_DIR="$TMPDIR_TEST/native-src-app" "$REAL_SH" "$INSTALL_SH" --from-source >/dev/null 2>&1 &&
	[ "$("$TMPDIR_TEST/native-src-app/bin/gg-docs" --version)" = "gg-docs trail 0.28.0+gg.source" ]; then
	pass "--from-source with cargo installs a gg-docs reporting trail's version"
else
	fail "--from-source with cargo did not install gg-docs"
fi
for mode in fail stale; do
	if GG_TEST_NATIVE="$mode" PATH="$STUB_CARGO:$PATH" HOME="$TMPDIR_TEST/home-native-src" GG_INSTALL_DIR="$TMPDIR_TEST/native-$mode-bin" \
		GG_APP_DIR="$TMPDIR_TEST/native-$mode-app" "$REAL_SH" "$INSTALL_SH" --from-source >/dev/null 2>"$TMPDIR_TEST/native-$mode.err"; then
		fail "--from-source with a $mode gg-docs build installed"
	elif grep -q 'nothing was installed' "$TMPDIR_TEST/native-$mode.err" &&
		{ [ "$mode" = stale ] || grep -q 'building the gg-\* binaries failed' "$TMPDIR_TEST/native-$mode.err"; } &&
		{ [ "$mode" = fail ] || grep -q 'built gg-docs does not report version trail 0.28.0+gg.source' "$TMPDIR_TEST/native-$mode.err"; } &&
		[ ! -e "$TMPDIR_TEST/native-$mode-bin" ] && [ ! -e "$TMPDIR_TEST/native-$mode-app" ]; then
		pass "--from-source with a $mode gg-docs build refuses before anything is installed"
	else
		fail "--from-source $mode gg-docs: wrong error or target touched: $(cat "$TMPDIR_TEST/native-$mode.err")"
	fi
done
if PATH="$STUB_NOCARGO:$PATH" HOME="$TMPDIR_TEST/home-native-src" GG_INSTALL_DIR="$TMPDIR_TEST/nocargo-bin" \
	GG_APP_DIR="$TMPDIR_TEST/nocargo-app" "$REAL_SH" "$INSTALL_SH" --from-source >/dev/null 2>"$TMPDIR_TEST/nocargo.err" &&
	grep -q "cargo is not available, so 'trail docs' will not work" "$TMPDIR_TEST/nocargo.err" &&
	[ "$("$TMPDIR_TEST/nocargo-bin/trail" --version)" = "trail 0.28.0+gg.source" ] &&
	[ ! -e "$TMPDIR_TEST/nocargo-app/bin/gg-docs" ]; then
	pass "--from-source without cargo installs trail and warns that trail docs needs a gg-docs"
else
	fail "--from-source without cargo: $(cat "$TMPDIR_TEST/nocargo.err")"
fi

# Re-run --check after install sees existing trail without executing it
if GG_INSTALL_DIR="$SRC_BIN" "$REAL_SH" "$INSTALL_SH" --check | grep -q 'Existing install found at .*/src-bin/trail'; then
	pass "--check reports installed path without executing trail"
else
	fail "--check did not report installed trail path"
fi

echo ""
if [ "$FAIL" -eq 0 ]; then
	echo "All install.sh offline tests passed."
	exit 0
else
	echo "Some install.sh tests failed." >&2
	exit 1
fi
