#!/bin/sh
# Installs GrievousGreps (`trail` and `graft`) on Linux or macOS:
#   curl -q --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL https://raw.githubusercontent.com/yungSNAT/GrievousGreps/main/install.sh | sh
#
# When a GitHub release is published (or GG_VERSION / GG_DOWNLOAD_URL names one), this script
# verifies the archive's SHA-256 checksum and archive entries (no absolute paths, ".." components
# or non-regular entries) and smoke-tests the extracted commands, and that each gg-* binary reports
# the same version as trail, before replacing any existing files.
# When GitHub has no published release yet, it falls back to building from source with git and
# Node >= 22.3.0 unless --release-only / GG_INSTALL_METHOD=release is set; with cargo available, a
# source install also builds the gg-* binaries.
#
# Options:
#   -h, --help          Show this help and exit
#   --check             Verify platform and required tools without changing disk or network
#   --from-source       Install from source via git + npm instead of a release archive
#   --release-only      Fail if no published GitHub release is available
#   --version <tag>     Release tag (default: latest), or branch/tag with --from-source
#   --dir <path>        Binary directory (default: $HOME/.local/bin)
#
# Environment variables:
#   GG_VERSION          Same as --version (default: latest)
#   GG_INSTALL_DIR      Same as --dir (default: $HOME/.local/bin)
#   GG_APP_DIR          Bundle directory (default: ${XDG_DATA_HOME:-$HOME/.local/share}/grievousgreps)
#   GG_DOWNLOAD_URL     HTTPS release base URL override (e.g. a mirror)
#   GG_REPO_URL         HTTPS git clone URL override (default: https://github.com/yungSNAT/GrievousGreps.git)
#   GG_SOURCE_REF       Git branch or tag for --from-source (default: repository HEAD)
#   GG_INSTALL_METHOD   auto (default), release or source
set -eu

main() {
	REPO="yungSNAT/GrievousGreps"
	ASSET_PREFIX="grievousgreps"
	INSTALL_DIR="${GG_INSTALL_DIR:-$HOME/.local/bin}"
	DEFAULT_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
	APP_DIR="${GG_APP_DIR:-$DEFAULT_DATA_HOME/grievousgreps}"
	VERSION="${GG_VERSION:-latest}"
	DOWNLOAD_URL="${GG_DOWNLOAD_URL:-}"
	REPO_URL="${GG_REPO_URL:-https://github.com/${REPO}.git}"
	SOURCE_REF="${GG_SOURCE_REF:-}"
	INSTALL_METHOD="${GG_INSTALL_METHOD:-auto}"
	CHECK_ONLY=0

	TMP_DIR=""
	STAGING_APP=""
	OLD_APP=""
	APP_RENAMED=""
	APP_INSTALLED=""
	RENAMING=""
	RENAME_ATTEMPTED=""
	KEEP_OLD=""
	KEEP_OLD_APP=""
	COMMITTED=""
	BIN_LIST=""
	BIN_TARGET_ERR=""
	BINS_REPLACED=""
	STAGE_BIN_DIR=""
	LOCK_BIN=""
	LOCK_APP=""
	LOCK_BIN_STAGE=""
	LOCK_APP_STAGE=""
	LOCK_SLOT=""
	LOCK_STAGE=""
	PARENT_DIR=""
	LOCK_TIMEOUT=30
	SIGNAL_DEFER=0
	PENDING_SIGNAL=""
	IN_CLEANUP=0
	BASE_URL=""
	RELEASE_FOUND=0
	DARWIN_VOL_CASE_SENSITIVE=0
	DARWIN_VOL_HFS=0
	final_ver=""

	fail() {
		printf 'grievousgreps install: %s\n' "$*" >&2
		exit 1
	}

	info() {
		printf 'grievousgreps install: %s\n' "$*"
	}

	warn() {
		printf 'grievousgreps install: warning: %s\n' "$*" >&2
	}

	usage() {
		cat <<'EOF'
Usage: install.sh [OPTIONS]

Install GrievousGreps (`trail` and `graft`) from a checksummed GitHub release,
or fall back to building from git when no release is published yet.

Options:
  -h, --help          Show this help and exit
  --check             Check platform, tools and any existing install; writes nothing
  --from-source       Clone and build with git + npm instead of a release archive
  --release-only      Fail if GitHub has no published release yet
  --version <tag>     Release tag (default: latest), or branch/tag with --from-source
  --dir <path>        Target folder for `trail` and `graft` (default: ~/.local/bin)

Environment:
  GG_VERSION, GG_INSTALL_DIR, GG_APP_DIR, GG_DOWNLOAD_URL, GG_REPO_URL,
  GG_SOURCE_REF, GG_INSTALL_METHOD (auto|release|source)
EOF
	}

	while [ "$#" -gt 0 ]; do
		case "$1" in
		-h | --help)
			usage
			exit 0
			;;
		--check)
			CHECK_ONLY=1
			shift
			;;
		--from-source)
			INSTALL_METHOD="source"
			shift
			;;
		--release-only)
			INSTALL_METHOD="release"
			shift
			;;
		--version)
			[ "$#" -ge 2 ] || fail "--version needs an argument."
			[ -n "$2" ] || fail "--version cannot be empty."
			VERSION="$2"
			shift 2
			;;
		--version=*)
			VERSION="${1#--version=}"
			[ -n "$VERSION" ] || fail "--version cannot be empty."
			shift
			;;
		--dir)
			[ "$#" -ge 2 ] || fail "--dir needs an argument."
			[ -n "$2" ] || fail "--dir cannot be empty."
			INSTALL_DIR="$2"
			shift 2
			;;
		--dir=*)
			INSTALL_DIR="${1#--dir=}"
			[ -n "$INSTALL_DIR" ] || fail "--dir cannot be empty."
			shift
			;;
		*)
			fail "unknown option: $1 (run with --help)"
			;;
		esac
	done

	case "$INSTALL_METHOD" in
	auto | release | source) ;;
	*) fail "GG_INSTALL_METHOD must be auto, release or source, got: $INSTALL_METHOD" ;;
	esac

	[ -n "$INSTALL_DIR" ] || fail "--dir cannot be empty."
	[ -n "$APP_DIR" ] || fail "bundle directory cannot be empty."

	NL=$(printf '\n_')
	NL="${NL%_}"
	CR=$(printf '\r')
	TAB=$(printf '\t')

	reject_control_path() {
		path_label="$1"
		path_val="$2"
		case "$path_val" in
		*"$NL"* | *"$CR"*)
			fail "$path_label cannot contain newline or carriage-return characters."
			;;
		esac
	}

	ascii_tolower() {
		str="$1"
		LOWER_VAL=""
		case "$str" in
		*[ABCDEFGHIJKLMNOPQRSTUVWXYZ]*) ;;
		*)
			LOWER_VAL="$str"
			return 0
			;;
		esac
		while [ -n "$str" ]; do
			rest="${str#?}"
			ch="${str%"$rest"}"
			case "$ch" in
			A) ch=a ;; B) ch=b ;; C) ch=c ;; D) ch=d ;; E) ch=e ;; F) ch=f ;;
			G) ch=g ;; H) ch=h ;; I) ch=i ;; J) ch=j ;; K) ch=k ;; L) ch=l ;;
			M) ch=m ;; N) ch=n ;; O) ch=o ;; P) ch=p ;; Q) ch=q ;; R) ch=r ;;
			S) ch=s ;; T) ch=t ;; U) ch=u ;; V) ch=v ;; W) ch=w ;; X) ch=x ;;
			Y) ch=y ;; Z) ch=z ;;
			esac
			LOWER_VAL="$LOWER_VAL$ch"
			str="$rest"
		done
	}

	resolve_physical_path() {
		p="$1"
		while [ "${p#//}" != "$p" ]; do
			p="/${p#//}"
		done
		while [ "$p" != "/" ] && [ "${p%/}" != "$p" ]; do
			p="${p%/}"
		done
		case "$p" in
		/*) ;;
		*)
			cur=$(pwd -P && printf x) || return 1
			cur="${cur%x}"
			cur="${cur%"$NL"}"
			if [ "$cur" = "/" ]; then
				p="/$p"
			else
				p="$cur/$p"
			fi
			;;
		esac
		if [ -d "$p" ]; then
			if resolved=$(unset CDPATH; cd -P -- "$p" 2>/dev/null && pwd -P && printf x); then
				resolved="${resolved%x}"
				resolved="${resolved%"$NL"}"
				printf '%sx' "$resolved"
				return 0
			fi
		fi
		probe="$p"
		suffix=""
		while [ "$probe" != "/" ] && [ -n "$probe" ]; do
			if [ -d "$probe" ]; then
				if resolved=$(unset CDPATH; cd -P -- "$probe" 2>/dev/null && pwd -P && printf x); then
					resolved="${resolved%x}"
					resolved="${resolved%"$NL"}"
					case "$suffix" in
					*/.. | */../*) return 1 ;;
					esac
					if [ "$resolved" = "/" ]; then
						printf '/%sx' "${suffix#/}"
					elif [ -n "$suffix" ]; then
						printf '%s%sx' "$resolved" "$suffix"
					else
						printf '%sx' "$resolved"
					fi
					return 0
				fi
			fi
			base="${probe##*/}"
			parent="${probe%/*}"
			while [ "$parent" != "/" ] && [ "${parent%/}" != "$parent" ]; do
				parent="${parent%/}"
			done
			[ -n "$parent" ] || parent="/"
			if [ "$base" != "." ]; then
				suffix="/$base$suffix"
			fi
			[ "$parent" != "$probe" ] || break
			probe="$parent"
		done
		case "$suffix" in
		*/.. | */../*) return 1 ;;
		esac
		if [ -n "$suffix" ]; then
			printf '%sx' "$suffix"
		else
			printf '/x'
		fi
	}

	deepest_existing_dir() {
		probe="$1"
		while [ -n "$probe" ] && [ "$probe" != "/" ] && [ ! -d "$probe" ]; do
			parent="${probe%/*}"
			[ -n "$parent" ] || parent="/"
			probe="$parent"
		done
		[ -d "$probe" ] || probe="/"
		printf '%sx' "$probe"
	}

	path_suffix_from() {
		full_p="$1"
		base_p="$2"
		if [ "$base_p" = "/" ]; then
			printf '%sx' "$full_p"
		else
			printf '%sx' "${full_p#"$base_p"}"
		fi
	}

	darwin_volume_semantics() {
		vol_anc="$1"
		DARWIN_VOL_CASE_SENSITIVE=0
		DARWIN_VOL_HFS=0
		du_cmd=""
		if command -v diskutil >/dev/null 2>&1; then
			du_cmd="diskutil"
		elif [ -x /usr/sbin/diskutil ]; then
			du_cmd="/usr/sbin/diskutil"
		else
			return 0
		fi
		du_target="$vol_anc"
		df_cmd=""
		if command -v df >/dev/null 2>&1; then
			df_cmd="df"
		elif [ -x /bin/df ]; then
			df_cmd="/bin/df"
		fi
		if [ -n "$df_cmd" ]; then
			df_out=$("$df_cmd" -P -- "$vol_anc" 2>/dev/null || true)
			case "$df_out" in
			*"$NL"*)
				df_line2="${df_out#*"$NL"}"
				df_line2="${df_line2%%"$NL"*}"
				while :; do
					case "$df_line2" in
					" "*) df_line2="${df_line2# }" ;;
					"$TAB"*) df_line2="${df_line2#"$TAB"}" ;;
					*) break ;;
					esac
				done
				df_dev="${df_line2%% *}"
				df_dev="${df_dev%%"$TAB"*}"
				case "$df_dev" in
				/dev/?*) du_target="$df_dev" ;;
				esac
				;;
			esac
		fi
		du_info=$("$du_cmd" info "$du_target" 2>/dev/null || true)
		[ -n "$du_info" ] || return 0
		du_rest="$du_info$NL"
		while [ -n "$du_rest" ]; do
			du_line="${du_rest%%"$NL"*}"
			du_rest="${du_rest#*"$NL"}"
			du_line="${du_line%"$CR"}"
			while :; do
				case "$du_line" in
				" "*) du_line="${du_line# }" ;;
				"$TAB"*) du_line="${du_line#"$TAB"}" ;;
				*) break ;;
				esac
			done
			case "$du_line" in
			"File System Personality:"* | "Name (User Visible):"*)
				ascii_tolower "$du_line"
				case "$LOWER_VAL" in
				*case-sensitive*) DARWIN_VOL_CASE_SENSITIVE=1 ;;
				esac
				case "$LOWER_VAL" in
				*hfs* | *"mac os extended"*) DARWIN_VOL_HFS=1 ;;
				esac
				;;
			esac
		done
	}

	darwin_fold_path() {
		fold_in="$1"
		fold_case="${2:-1}"
		hfs_tn1150="${3:-0}"
		perl_cmd=""
		if command -v perl >/dev/null 2>&1; then
			perl_cmd="perl"
		elif [ -x /usr/bin/perl ]; then
			perl_cmd="/usr/bin/perl"
		fi
		if [ -n "$perl_cmd" ]; then
			# shellcheck disable=SC2016
			if folded=$("$perl_cmd" -e '
				use strict;
				use Encode qw(decode encode FB_CROAK);
				use Unicode::Normalize qw(NFD reorder);
				my ($s, $fold_case, $hfs_tn1150) = @ARGV;
				my $norm = $hfs_tn1150 ? sub {
					reorder(join "", map {
						/[^\x{2000}-\x{2FFF}\x{F900}-\x{FAFF}\x{2F800}-\x{2FAFF}]+/ ? NFD($_) : $_
					} split /([\x{2000}-\x{2FFF}\x{F900}-\x{FAFF}\x{2F800}-\x{2FAFF}]+)/, $_[0]);
				} : sub { NFD($_[0]) };
				my $out = eval {
					my $u = decode("UTF-8", $s, FB_CROAK);
					$u = $norm->($u);
					$u = $norm->(CORE::fc($u)) if $fold_case;
					encode("UTF-8", $u, FB_CROAK);
				};
				if ($@) {
					$out = $s;
					$out =~ tr/A-Z/a-z/ if $fold_case;
				}
				print $out, "x";
			' -- "$fold_in" "$fold_case" "$hfs_tn1150" 2>/dev/null); then
				FOLDED_VAL="${folded%x}"
				return 0
			fi
		fi
		if [ "$fold_case" -eq 1 ]; then
			ascii_tolower "$fold_in"
			FOLDED_VAL="$LOWER_VAL"
		else
			FOLDED_VAL="$fold_in"
		fi
	}

	paths_overlap() {
		p_install="$1"
		p_app="$2"
		if [ "$p_install" = "$p_app" ]; then
			fail "GG_INSTALL_DIR and GG_APP_DIR cannot be the same directory ($INSTALL_DIR)."
		fi
		case "$p_app/" in
		"$p_install/"*)
			fail "GG_APP_DIR ($APP_DIR) cannot be inside GG_INSTALL_DIR ($INSTALL_DIR)."
			;;
		esac
		case "$p_install/" in
		"$p_app/"*)
			fail "GG_INSTALL_DIR ($INSTALL_DIR) cannot be inside GG_APP_DIR ($APP_DIR)."
			;;
		esac
	}

	check_non_overlapping_dirs() {
		paths_overlap "$INSTALL_DIR" "$APP_DIR"
		case "$(uname -s 2>/dev/null || true)" in
		Darwin) ;;
		*) return 0 ;;
		esac

		anc_install=$(deepest_existing_dir "$INSTALL_DIR")
		anc_install="${anc_install%x}"
		anc_app=$(deepest_existing_dir "$APP_DIR")
		anc_app="${anc_app%x}"

		if [ -d "$INSTALL_DIR" ]; then
			probe="$anc_app"
			while :; do
				if [ "$probe" -ef "$INSTALL_DIR" ]; then
					if [ "$probe" = "$APP_DIR" ]; then
						fail "GG_INSTALL_DIR and GG_APP_DIR cannot be the same directory ($INSTALL_DIR)."
					fi
					fail "GG_APP_DIR ($APP_DIR) cannot be inside GG_INSTALL_DIR ($INSTALL_DIR)."
				fi
				[ "$probe" != "/" ] || break
				parent="${probe%/*}"
				[ -n "$parent" ] || parent="/"
				probe="$parent"
			done
		fi
		if [ -d "$APP_DIR" ]; then
			probe="$anc_install"
			while :; do
				if [ "$probe" -ef "$APP_DIR" ]; then
					fail "GG_INSTALL_DIR ($INSTALL_DIR) cannot be inside GG_APP_DIR ($APP_DIR)."
				fi
				[ "$probe" != "/" ] || break
				parent="${probe%/*}"
				[ -n "$parent" ] || parent="/"
				probe="$parent"
			done
		fi

		common_anc_install=""
		common_anc_app=""
		p_install="$anc_install"
		while :; do
			p_app="$anc_app"
			while :; do
				if [ "$p_install" -ef "$p_app" ]; then
					common_anc_install="$p_install"
					common_anc_app="$p_app"
					break 2
				fi
				[ "$p_app" != "/" ] || break
				parent="${p_app%/*}"
				[ -n "$parent" ] || parent="/"
				p_app="$parent"
			done
			[ "$p_install" != "/" ] || break
			parent="${p_install%/*}"
			[ -n "$parent" ] || parent="/"
			p_install="$parent"
		done
		if [ -z "$common_anc_install" ]; then
			common_anc_install="/"
			common_anc_app="/"
		fi

		if ! [ "$common_anc_install" -ef "$anc_install" ] && ! [ "$common_anc_app" -ef "$anc_app" ]; then
			return 0
		fi

		suf_install=$(path_suffix_from "$INSTALL_DIR" "$common_anc_install")
		suf_install="${suf_install%x}"
		suf_app=$(path_suffix_from "$APP_DIR" "$common_anc_app")
		suf_app="${suf_app%x}"
		darwin_volume_semantics "$common_anc_install"
		if [ "$DARWIN_VOL_CASE_SENSITIVE" -eq 1 ]; then
			fold_mode=0
		else
			fold_mode=1
		fi
		darwin_fold_path "$suf_install" "$fold_mode" "$DARWIN_VOL_HFS"
		cmp_install="$FOLDED_VAL"
		darwin_fold_path "$suf_app" "$fold_mode" "$DARWIN_VOL_HFS"
		cmp_app="$FOLDED_VAL"
		paths_overlap "$cmp_install" "$cmp_app"
	}

	reject_control_path "GG_INSTALL_DIR" "$INSTALL_DIR"
	reject_control_path "GG_APP_DIR" "$APP_DIR"
	INSTALL_DIR=$(resolve_physical_path "$INSTALL_DIR") || fail "could not resolve install directory: $INSTALL_DIR"
	INSTALL_DIR="${INSTALL_DIR%x}"
	APP_DIR=$(resolve_physical_path "$APP_DIR") || fail "could not resolve bundle directory: $APP_DIR"
	APP_DIR="${APP_DIR%x}"
	reject_control_path "GG_INSTALL_DIR" "$INSTALL_DIR"
	reject_control_path "GG_APP_DIR" "$APP_DIR"
	[ "$APP_DIR" != "/" ] || fail "bundle directory cannot be /."
	[ "$INSTALL_DIR" != "/" ] || fail "install directory cannot be /."
	check_non_overlapping_dirs

	detect_platform() {
		raw_os=$(uname -s)
		case "$raw_os" in
		Linux) OS="linux" ;;
		Darwin) OS="darwin" ;;
		CYGWIN* | MINGW* | MSYS*)
			fail "this script installs on Linux and macOS; on Windows install from git with Node >= 22.3.0 (README.md#install)."
			;;
		*)
			fail "unsupported operating system: $raw_os"
			;;
		esac

		raw_arch=$(uname -m)
		case "$raw_arch" in
		x86_64 | amd64) ARCH="x86_64" ;;
		aarch64 | arm64) ARCH="aarch64" ;;
		*)
			fail "unsupported architecture: $raw_arch; only x86_64 and aarch64 are supported."
			;;
		esac

		FALLBACK_TARGET=""
		case "$OS" in
		linux)
			TARGET="${ARCH}-unknown-linux-musl"
			FALLBACK_TARGET="${ARCH}-unknown-linux-gnu"
			;;
		darwin)
			TARGET="${ARCH}-apple-darwin"
			;;
		esac
	}

	find_sha256_cmd() {
		if command -v sha256sum >/dev/null 2>&1; then
			SHA_TOOL="sha256sum"
		elif command -v shasum >/dev/null 2>&1; then
			SHA_TOOL="shasum"
		else
			SHA_TOOL=""
		fi
	}

	compute_sha256() {
		file="$1"
		case "$SHA_TOOL" in
		sha256sum)
			sha256sum "$file" | awk '{print tolower($1)}'
			;;
		shasum)
			shasum -a 256 "$file" | awk '{print tolower($1)}'
			;;
		*)
			fail "sha256sum or shasum is required to verify downloads."
			;;
		esac
	}

	check_https_url() {
		label="$1"
		value="$2"
		case "$value" in
		https://?*) ;;
		*)
			fail "$label must use HTTPS: $value"
			;;
		esac
	}

	check_node() {
		command -v node >/dev/null 2>&1 || return 1
		node -e 'const p = process.versions.node.split(".").map(Number); if (p[0] < 22 || (p[0] === 22 && p[1] < 3)) process.exit(1);' </dev/null 2>/dev/null
	}

	run_check() {
		detect_platform
		find_sha256_cmd
		info "Platform: $OS/$ARCH (target $TARGET)"

		missing_release=""
		command -v curl >/dev/null 2>&1 || missing_release="${missing_release} curl"
		command -v tar >/dev/null 2>&1 || missing_release="${missing_release} tar"
		[ -n "$SHA_TOOL" ] || missing_release="${missing_release} sha256sum/shasum"

		missing_source=""
		command -v git >/dev/null 2>&1 || missing_source="${missing_source} git"
		if ! check_node; then
			missing_source="${missing_source} node(>=22.3.0)"
		fi
		command -v npm >/dev/null 2>&1 || missing_source="${missing_source} npm"

		if [ "$INSTALL_METHOD" = "release" ] && [ -n "$missing_release" ]; then
			fail "missing required release tools:${missing_release}"
		fi
		if [ "$INSTALL_METHOD" = "source" ] && [ -n "$missing_source" ]; then
			fail "missing required source tools:${missing_source}"
		fi
		if [ "$INSTALL_METHOD" = "auto" ] && [ -n "$missing_release" ] && [ -n "$missing_source" ]; then
			fail "neither release tools (missing:${missing_release}) nor source tools (missing:${missing_source}) are ready."
		fi
		if [ "$INSTALL_METHOD" = "auto" ] && ! command -v curl >/dev/null 2>&1; then
			fail "default release discovery requires curl (missing: curl; pass --from-source to build without curl)."
		fi

		if [ -z "$missing_release" ]; then
			info "Release verification tools: ready ($SHA_TOOL, curl, tar)."
		else
			warn "Release tools missing:${missing_release}"
		fi
		if [ -z "$missing_source" ]; then
			info "Source build tools: ready (git, node $(node -v </dev/null), npm)."
		else
			info "Source build tools unavailable:${missing_source}"
		fi

		if [ -x "$INSTALL_DIR/trail" ]; then
			info "Existing install found at $INSTALL_DIR/trail"
		elif [ -e "$INSTALL_DIR/trail" ] || [ -L "$INSTALL_DIR/trail" ]; then
			info "Existing entry at $INSTALL_DIR/trail (not executable)"
		elif other_trail=$(command -v trail 2>/dev/null); then
			info "Target install directory: $INSTALL_DIR (not yet installed; PATH has $other_trail)"
		else
			info "Target install directory: $INSTALL_DIR (not yet installed)"
		fi
		exit 0
	}

	run_shielded() {
		(
			trap '' HUP INT TERM
			exec "$@"
		)
	}

	restore_bins() {
		for bin in $BIN_LIST; do
			case " ${BINS_REPLACED:-} " in
			*" $bin "*)
				if [ -e "$INSTALL_DIR/.$bin.old" ] || [ -L "$INSTALL_DIR/.$bin.old" ]; then
					if ! run_shielded mv -f -- "$INSTALL_DIR/.$bin.old" "$INSTALL_DIR/$bin"; then
						KEEP_OLD=1
						printf 'grievousgreps install: old %s kept at %s\n' "$bin" "$INSTALL_DIR/.$bin.old" >&2
					fi
				else
					run_shielded rm -f -- "$INSTALL_DIR/$bin" || true
				fi
				;;
			esac
		done
		BINS_REPLACED=""
	}

	restore_app() {
		[ -n "${APP_RENAMED:-}${APP_INSTALLED:-}" ] || return 0
		if [ -n "${OLD_APP:-}" ] && [ -d "$OLD_APP" ]; then
			if [ -d "$APP_DIR" ]; then
				run_shielded rm -rf -- "$APP_DIR" || {
					KEEP_OLD_APP=1
					printf 'grievousgreps install: old bundle kept at %s\n' "$OLD_APP" >&2
					return 1
				}
			fi
			if run_shielded mv -f -- "$OLD_APP" "$APP_DIR"; then
				APP_INSTALLED=""
				APP_RENAMED=""
				OLD_APP=""
				return 0
			fi
			if [ -d "$APP_DIR" ] && [ ! -e "$OLD_APP" ] && [ ! -L "$OLD_APP" ]; then
				APP_INSTALLED=""
				APP_RENAMED=""
				OLD_APP=""
				return 0
			fi
			KEEP_OLD_APP=1
			printf 'grievousgreps install: old bundle kept at %s\n' "$OLD_APP" >&2
			return 1
		elif [ -n "${APP_INSTALLED:-}" ] && [ -d "$APP_DIR" ]; then
			run_shielded rm -rf -- "$APP_DIR" || true
		fi
		APP_INSTALLED=""
		APP_RENAMED=""
	}

	reconcile_rollback_state() {
		[ -z "${COMMITTED:-}" ] && [ -z "${KEEP_OLD_APP:-}" ] && [ -n "${RENAME_ATTEMPTED:-}" ] || return 0
		if [ -n "${OLD_APP:-}" ] && [ -d "$OLD_APP" ]; then
			if [ ! -e "$APP_DIR" ] && [ ! -L "$APP_DIR" ]; then
				APP_RENAMED=1
				RENAMING=1
			elif [ -n "${STAGING_APP:-}" ] && [ ! -e "$STAGING_APP" ] && [ ! -L "$STAGING_APP" ] && [ -d "$APP_DIR" ]; then
				APP_RENAMED=1
				APP_INSTALLED=1
				RENAMING=1
			fi
		elif [ -n "${APP_INSTALLED:-}" ] && [ -d "$APP_DIR" ]; then
			RENAMING=1
		fi
	}

	flush_pending_signal() {
		if [ "${SIGNAL_DEFER:-0}" -eq 0 ] && [ -n "${PENDING_SIGNAL:-}" ]; then
			PENDING_SIGNAL=""
			if [ "${IN_CLEANUP:-0}" -eq 0 ]; then
				trap '' HUP INT TERM
				trap - EXIT
				cleanup
				exit 1
			fi
		fi
	}

	rollback_install() {
		[ -n "${RENAMING:-}" ] || return 0
		SIGNAL_DEFER=$((SIGNAL_DEFER + 1))
		RENAMING=""
		restore_bins || true
		restore_app || true
		APP_INSTALLED=""
		APP_RENAMED=""
		RENAME_ATTEMPTED=""
		SIGNAL_DEFER=$((SIGNAL_DEFER - 1))
		if [ "${IN_CLEANUP:-0}" -eq 0 ]; then
			flush_pending_signal
		fi
	}

	parent_dir_of() {
		p_in="$1"
		while [ "$p_in" != "/" ] && [ "${p_in%/}" != "$p_in" ]; do
			p_in="${p_in%/}"
		done
		case "$p_in" in
		/) PARENT_DIR="/" ;;
		*/*)
			p_in="${p_in%/*}"
			while [ "$p_in" != "/" ] && [ "${p_in%/}" != "$p_in" ]; do
				p_in="${p_in%/}"
			done
			[ -n "$p_in" ] || p_in="/"
			PARENT_DIR="$p_in"
			;;
		*) PARENT_DIR="." ;;
		esac
	}

	set_lock_slot() {
		case "$1" in
		bin) LOCK_BIN="$2" ;;
		app) LOCK_APP="$2" ;;
		esac
	}

	get_lock_slot() {
		case "$1" in
		bin) LOCK_SLOT="${LOCK_BIN:-}" ;;
		app) LOCK_SLOT="${LOCK_APP:-}" ;;
		*) LOCK_SLOT="" ;;
		esac
	}

	set_lock_stage() {
		case "$1" in
		bin) LOCK_BIN_STAGE="$2" ;;
		app) LOCK_APP_STAGE="$2" ;;
		esac
	}

	get_lock_stage() {
		case "$1" in
		bin) LOCK_STAGE="${LOCK_BIN_STAGE:-}" ;;
		app) LOCK_STAGE="${LOCK_APP_STAGE:-}" ;;
		*) LOCK_STAGE="" ;;
		esac
	}

	detach_and_remove_lock() {
		d_slot="$1"
		d_lock="$2"
		case "$d_lock" in
		*/.gg-rel.*/lock)
			d_stage="${d_lock%/*}"
			;;
		*)
			get_lock_stage "$d_slot"
			d_stage="$LOCK_STAGE"
			if [ -z "$d_stage" ] || [ -L "$d_stage" ] || [ ! -d "$d_stage" ]; then
				parent_dir_of "$d_lock"
				d_stage_tmpl="${PARENT_DIR%/}/.gg-rel.XXXXXX"
				d_stage=$(
					trap '' HUP INT TERM
					exec mktemp -d "$d_stage_tmpl"
				) || return 1
				if [ -z "$d_stage" ] || [ -L "$d_stage" ] || [ ! -d "$d_stage" ]; then
					return 1
				fi
				set_lock_stage "$d_slot" "$d_stage"
			fi
			d_detached="$d_stage/lock"
			run_shielded mv -f -- "$d_lock" "$d_detached" || true
			if [ -d "$d_detached" ] && [ ! -L "$d_detached" ]; then
				set_lock_slot "$d_slot" "$d_detached"
			elif [ ! -e "$d_detached" ] && [ ! -L "$d_detached" ]; then
				return 1
			else
				run_shielded rm -rf -- "$d_stage" 2>/dev/null || true
				if [ ! -e "$d_stage" ] && [ ! -L "$d_stage" ]; then
					set_lock_stage "$d_slot" ""
				fi
				return 1
			fi
			;;
		esac
		run_shielded rm -rf -- "$d_stage" || true
		if [ ! -e "$d_stage" ] && [ ! -L "$d_stage" ]; then
			set_lock_slot "$d_slot" ""
			set_lock_stage "$d_slot" ""
			return 0
		fi
		return 1
	}

	release_one_lock() {
		slot="$1"
		lock_dir="$2"
		[ -n "$lock_dir" ] || return 0
		case "$lock_dir" in
		*/.gg-rel.*/lock)
			d_stage="${lock_dir%/*}"
			if [ ! -e "$d_stage" ] && [ ! -L "$d_stage" ]; then
				set_lock_slot "$slot" ""
				set_lock_stage "$slot" ""
				return 0
			fi
			if detach_and_remove_lock "$slot" "$lock_dir"; then
				return 0
			fi
			return 1
			;;
		esac
		if [ -L "$lock_dir" ] || [ ! -d "$lock_dir" ]; then
			set_lock_slot "$slot" ""
			return 0
		fi
		if lock_pid=$(
			trap '' HUP INT TERM
			exec cat -- "$lock_dir/pid" 2>/dev/null
		); then
			if [ -n "$lock_pid" ] && [ "$lock_pid" != "$$" ]; then
				set_lock_slot "$slot" ""
				return 0
			fi
		fi
		if [ -L "$lock_dir" ] || [ ! -d "$lock_dir" ]; then
			set_lock_slot "$slot" ""
			return 0
		fi
		if detach_and_remove_lock "$slot" "$lock_dir"; then
			return 0
		fi
		get_lock_slot "$slot"
		cur_lock="$LOCK_SLOT"
		if [ "$cur_lock" != "$lock_dir" ]; then
			return 1
		fi
		if [ -L "$lock_dir" ] || [ ! -d "$lock_dir" ]; then
			set_lock_slot "$slot" ""
			return 0
		fi
		if lock_pid=$(
			trap '' HUP INT TERM
			exec cat -- "$lock_dir/pid" 2>/dev/null
		); then
			if [ -n "$lock_pid" ] && [ "$lock_pid" != "$$" ]; then
				set_lock_slot "$slot" ""
				return 0
			fi
		fi
		return 1
	}

	release_locks() {
		SIGNAL_DEFER=$((SIGNAL_DEFER + 1))
		for r_slot in app bin; do
			get_lock_slot "$r_slot"
			if [ -n "$LOCK_SLOT" ]; then
				release_one_lock "$r_slot" "$LOCK_SLOT" || true
			fi
			get_lock_slot "$r_slot"
			get_lock_stage "$r_slot"
			r_stage="$LOCK_STAGE"
			if [ -n "$r_stage" ] && { [ -z "$LOCK_SLOT" ] || [ "${IN_CLEANUP:-0}" -eq 1 ]; }; then
				if [ ! -L "$r_stage" ] && [ -e "$r_stage" ]; then
					run_shielded rmdir -- "$r_stage" 2>/dev/null || run_shielded rm -rf -- "$r_stage" || true
				fi
				if [ ! -e "$r_stage" ] && [ ! -L "$r_stage" ]; then
					case "$LOCK_SLOT" in
					"$r_stage"/lock) set_lock_slot "$r_slot" "" ;;
					esac
					set_lock_stage "$r_slot" ""
				fi
			fi
		done
		SIGNAL_DEFER=$((SIGNAL_DEFER - 1))
		if [ "${IN_CLEANUP:-0}" -eq 0 ]; then
			flush_pending_signal
		fi
	}

	clean_staging_and_backups() {
		if [ -n "${STAGING_APP:-}" ] && { [ -e "$STAGING_APP" ] || [ -L "$STAGING_APP" ]; }; then
			rm -rf -- "$STAGING_APP" || true
		fi
		if [ -n "${OLD_APP:-}" ] && { [ -e "$OLD_APP" ] || [ -L "$OLD_APP" ]; } && [ -z "${APP_RENAMED:-}" ] && [ -z "${KEEP_OLD_APP:-}" ] && { [ -n "${COMMITTED:-}" ] || [ -e "$APP_DIR" ] || [ -L "$APP_DIR" ]; }; then
			rm -rf -- "$OLD_APP" || true
			OLD_APP=""
		fi
		for bin in $BIN_LIST; do
			rm -f -- "$INSTALL_DIR/.$bin.new" || true
			if [ -z "${KEEP_OLD:-}" ]; then
				rm -f -- "$INSTALL_DIR/.$bin.old" || true
			fi
		done
	}

	commit_install() {
		SIGNAL_DEFER=$((SIGNAL_DEFER + 1))
		RENAMING=""
		RENAME_ATTEMPTED=""
		APP_RENAMED=""
		APP_INSTALLED=""
		BINS_REPLACED=""
		clean_staging_and_backups
		COMMITTED=1
		BIN_LIST=""
		STAGING_APP=""
		OLD_APP=""
		release_locks
		SIGNAL_DEFER=$((SIGNAL_DEFER - 1))
		flush_pending_signal
	}

	cleanup() {
		[ "${IN_CLEANUP:-0}" -eq 0 ] || return 0
		IN_CLEANUP=1
		trap '' HUP INT TERM
		trap - EXIT
		reconcile_rollback_state
		if [ -n "${RENAMING:-}" ]; then
			rollback_install
		fi
		if [ -n "${TMP_DIR:-}" ] && [ -d "$TMP_DIR" ]; then
			rm -rf -- "$TMP_DIR" || true
		fi
		if [ -z "${COMMITTED:-}" ]; then
			clean_staging_and_backups
		fi
		release_locks
	}

	on_signal() {
		sig="${1:-TERM}"
		if [ "${IN_CLEANUP:-0}" -eq 1 ]; then
			return 0
		fi
		if [ "${SIGNAL_DEFER:-0}" -gt 0 ]; then
			PENDING_SIGNAL="$sig"
			return 0
		fi
		trap '' HUP INT TERM
		trap - EXIT
		cleanup
		exit 1
	}

	ensure_tmp() {
		if [ -z "$TMP_DIR" ]; then
			TMP_DIR=$(mktemp -d)
			trap cleanup EXIT
			trap 'on_signal HUP' HUP
			trap 'on_signal INT' INT
			trap 'on_signal TERM' TERM
		fi
	}

	acquire_lock() {
		slot="$1"
		lock_dir="$2"
		ensure_tmp
		parent_dir_of "$lock_dir"
		parent_dir="$PARENT_DIR"
		mkdir -p -- "$parent_dir" || fail "could not create directory $parent_dir; nothing was installed."
		[ -w "$parent_dir" ] || fail "cannot write lock in $parent_dir; nothing was installed."
		stage_tmpl="${parent_dir%/}/.gg-rel.XXXXXX"
		SIGNAL_DEFER=$((SIGNAL_DEFER + 1))
		stage_dir=""
		if ! stage_dir=$(
			trap '' HUP INT TERM
			exec mktemp -d "$stage_tmpl" 2>/dev/null
		) || [ -z "$stage_dir" ] || [ -L "$stage_dir" ] || [ ! -d "$stage_dir" ]; then
			SIGNAL_DEFER=$((SIGNAL_DEFER - 1))
			flush_pending_signal
			fail "could not reserve lock staging directory in $parent_dir; nothing was installed."
		fi
		set_lock_stage "$slot" "$stage_dir"
		SIGNAL_DEFER=$((SIGNAL_DEFER - 1))
		flush_pending_signal
		ticks=0
		max_ticks=$((LOCK_TIMEOUT * 10))
		while :; do
			SIGNAL_DEFER=$((SIGNAL_DEFER + 1))
			if run_shielded mkdir -- "$lock_dir" 2>/dev/null; then
				set_lock_slot "$slot" "$lock_dir"
				if ! printf '%s\n' "$$" >"$lock_dir/pid" 2>/dev/null; then
					detach_and_remove_lock "$slot" "$lock_dir" || true
					SIGNAL_DEFER=$((SIGNAL_DEFER - 1))
					flush_pending_signal
					fail "could not record lock ownership in $lock_dir; nothing was installed."
				fi
				SIGNAL_DEFER=$((SIGNAL_DEFER - 1))
				flush_pending_signal
				break
			fi
			SIGNAL_DEFER=$((SIGNAL_DEFER - 1))
			flush_pending_signal
			if [ "$ticks" -ge "$max_ticks" ]; then
				fail "timed out waiting for active install lock $lock_dir."
			fi
			sleep 0.1 2>/dev/null || {
				sleep 1
				ticks=$((ticks + 9))
			}
			ticks=$((ticks + 1))
		done
	}

	fetch_status() {
		url="$1"
		out="$2"
		curl -q --proto '=https' --proto-redir '=https' --tlsv1.2 -sSL -o "$out" -w '%{http_code}' "$url" </dev/null
	}

	extract_checksum() {
		sum_file="$1"
		asset="$2"
		single_file="$3"
		awk -v asset="$asset" -v single="$single_file" '
			{ sub(/\r$/, "") }
			/^[[:space:]]*$/ || /^[[:space:]]*#/ { next }
			{
				hash = tolower($1)
				if (NF == 1 && single == 1) {
					count++
					found = hash
				} else if (NF >= 2) {
					name = $2
					sub(/^\*/, "", name)
					sub(/^\.\//, "", name)
					if (name == asset) {
						count++
						found = hash
					}
				}
			}
			END {
				if (count == 1 && length(found) == 64 && found ~ /^[0-9a-f]+$/) {
					print found
				} else if (count > 1) {
					print "DUPLICATE"
				}
			}
		' "$sum_file"
	}

	write_wrapper() {
		dest="$1"
		target_js="$2"
		escaped_js=$(printf '%s' "$target_js" | sed "s/'/'\\\\''/g")
		{
			printf '#!/bin/sh\n'
			printf "exec node '%s' \"\$@\"\n" "$escaped_js"
		} >"$dest"
	}

	check_bin_targets() {
		for bin in $BIN_LIST; do
			dest="$INSTALL_DIR/$bin"
			if [ -d "$dest" ]; then
				BIN_TARGET_ERR="refusing to overwrite directory destination $dest; nothing was installed."
				return 1
			elif [ -p "$dest" ]; then
				BIN_TARGET_ERR="refusing to overwrite FIFO destination $dest; nothing was installed."
				return 1
			elif [ -e "$dest" ] && [ ! -f "$dest" ]; then
				BIN_TARGET_ERR="refusing to overwrite non-regular destination $dest; nothing was installed."
				return 1
			fi
		done
	}

	stage_bins() {
		BIN_TARGET_ERR=""
		check_bin_targets || fail "$BIN_TARGET_ERR"
		for bin in $BIN_LIST; do
			rm -f -- "$INSTALL_DIR/.$bin.new" "$INSTALL_DIR/.$bin.old"
			cp -- "$STAGE_BIN_DIR/$bin" "$INSTALL_DIR/.$bin.new" || fail "could not write to $INSTALL_DIR; nothing was installed."
			chmod 755 "$INSTALL_DIR/.$bin.new"
		done
	}

	swap_bins() {
		BIN_TARGET_ERR=""
		if ! check_bin_targets; then
			rollback_install
			fail "$BIN_TARGET_ERR"
		fi
		for bin in $BIN_LIST; do
			if [ -e "$INSTALL_DIR/$bin" ] || [ -L "$INSTALL_DIR/$bin" ]; then
				if ! run_shielded cp -P -p -- "$INSTALL_DIR/$bin" "$INSTALL_DIR/.$bin.old"; then
					rollback_install
					fail "could not keep backup of $INSTALL_DIR/$bin; nothing was installed."
				fi
			fi
		done
		for bin in $BIN_LIST; do
			SIGNAL_DEFER=$((SIGNAL_DEFER + 1))
			prev_replaced="$BINS_REPLACED"
			BINS_REPLACED="$BINS_REPLACED $bin"
			if ! run_shielded mv -f -- "$INSTALL_DIR/.$bin.new" "$INSTALL_DIR/$bin"; then
				if [ -e "$INSTALL_DIR/.$bin.new" ] || [ -L "$INSTALL_DIR/.$bin.new" ]; then
					BINS_REPLACED="$prev_replaced"
				fi
				SIGNAL_DEFER=$((SIGNAL_DEFER - 1))
				flush_pending_signal
				rollback_install
				fail "could not replace binaries in $INSTALL_DIR; previous install restored."
			fi
			SIGNAL_DEFER=$((SIGNAL_DEFER - 1))
			flush_pending_signal
		done
	}

	install_bins_atomically() {
		stage_bin_dir="$1"
		staged_bins="$2"
		mkdir -p -- "$INSTALL_DIR" || fail "could not create directory $INSTALL_DIR; nothing was installed."
		acquire_lock bin "$INSTALL_DIR/.grievousgreps-install.lock"
		STAGE_BIN_DIR="$stage_bin_dir"
		BIN_LIST="$staged_bins"
		stage_bins
		RENAMING=1
		swap_bins
	}

	install_bundle_and_wrappers() {
		src_bundle="$1"
		parent_dir_of "$APP_DIR"
		app_parent="$PARENT_DIR"
		mkdir -p -- "$app_parent" "$INSTALL_DIR" || fail "could not create install directories; nothing was installed."
		acquire_lock bin "$INSTALL_DIR/.grievousgreps-install.lock"
		app_base="${APP_DIR##*/}"
		app_lock="${app_parent%/}/.${app_base}.grievousgreps-install.lock"
		if [ "$app_lock" != "$LOCK_BIN" ]; then
			acquire_lock app "$app_lock"
		fi

		STAGING_APP="${APP_DIR}.new.$$"
		OLD_APP="${APP_DIR}.old.$$"
		STAGE_BIN_DIR="$TMP_DIR/wrappers"
		BIN_LIST="trail graft"
		mkdir -p -- "$STAGE_BIN_DIR"
		rm -rf -- "$STAGING_APP" "$OLD_APP"

		# -p keeps modification times: trail --version names its commit only while dist/build-commit.txt is not
		# older than its code. The owner it keeps is the installer's: this run built the source bundle or
		# extracted the archive with -o, and extraction stripped set-id and group or world write bits.
		cp -RPp -- "$src_bundle" "$STAGING_APP" || fail "could not stage bundle in $STAGING_APP; nothing was installed."
		write_wrapper "$STAGE_BIN_DIR/trail" "$APP_DIR/dist/bin/trail.js"
		write_wrapper "$STAGE_BIN_DIR/graft" "$APP_DIR/dist/bin/graft.js"

		stage_bins

		RENAMING=1
		if [ -d "$APP_DIR" ]; then
			SIGNAL_DEFER=$((SIGNAL_DEFER + 1))
			RENAME_ATTEMPTED=1
			APP_RENAMED=1
			if ! run_shielded mv -f -- "$APP_DIR" "$OLD_APP"; then
				if [ ! -e "$APP_DIR" ] && [ ! -L "$APP_DIR" ] && [ -d "$OLD_APP" ]; then
					SIGNAL_DEFER=$((SIGNAL_DEFER - 1))
					flush_pending_signal
					rollback_install
					fail "could not replace existing bundle at $APP_DIR; previous install restored."
				fi
				APP_RENAMED=""
				RENAME_ATTEMPTED=""
				RENAMING=""
				SIGNAL_DEFER=$((SIGNAL_DEFER - 1))
				flush_pending_signal
				fail "could not replace existing bundle at $APP_DIR; nothing was installed."
			fi
			SIGNAL_DEFER=$((SIGNAL_DEFER - 1))
			flush_pending_signal
		else
			OLD_APP=""
		fi
		SIGNAL_DEFER=$((SIGNAL_DEFER + 1))
		RENAME_ATTEMPTED=1
		APP_INSTALLED=1
		if ! run_shielded mv -f -- "$STAGING_APP" "$APP_DIR"; then
			if [ ! -e "$APP_DIR" ] && [ ! -L "$APP_DIR" ]; then
				APP_INSTALLED=""
			fi
			SIGNAL_DEFER=$((SIGNAL_DEFER - 1))
			flush_pending_signal
			rollback_install
			fail "could not move new bundle into $APP_DIR; previous install restored."
		fi
		SIGNAL_DEFER=$((SIGNAL_DEFER - 1))
		flush_pending_signal

		swap_bins
	}

	verify_staged_bundle() {
		bundle_dir="$1"
		label="$2"
		trail_ver=$(node "$bundle_dir/dist/bin/trail.js" --version </dev/null 2>/dev/null) ||
			fail "$label trail failed --version smoke check; nothing was installed."
		node "$bundle_dir/dist/bin/graft.js" --version </dev/null >/dev/null 2>&1 ||
			fail "$label graft failed --version smoke check; nothing was installed."
		# Each gg-* binary must come from the same build as trail, which checks this again before running it.
		for native in "$bundle_dir"/bin/gg-*; do
			[ -f "$native" ] || continue
			[ "$("$native" --version </dev/null 2>/dev/null)" = "${native##*/} $trail_ver" ] ||
				fail "$label ${native##*/} does not report version $trail_ver; nothing was installed."
		done
	}

	verify_installed_commands() {
		ver_out=$("$INSTALL_DIR/trail" --version </dev/null 2>/dev/null) || return 1
		final_ver=$(printf '%s\n' "$ver_out" | head -n 1) || return 1
		[ -n "$final_ver" ] || return 1
		graft_out=$("$INSTALL_DIR/graft" --version </dev/null 2>/dev/null) || return 1
		graft_ver=$(printf '%s\n' "$graft_out" | head -n 1) || return 1
		[ -n "$graft_ver" ] || return 1
	}

	validate_release_tag() {
		tag="$1"
		label="$2"
		case "$tag" in
		"" | . | .. | -* | *[!A-Za-z0-9._+-]*)
			fail "$label: $tag"
			;;
		esac
	}

	validate_source_ref() {
		ref="$1"
		label="$2"
		case "$ref" in
		"" | . | .. | -* | /* | */ | *..* | *//* | *./* | */.* | *.lock | *.lock/* | *[!A-Za-z0-9._+/-]*)
			fail "$label: $ref"
			;;
		esac
	}

	run_git_clone() {
		(
			unset GIT_SSL_NO_VERIFY || true
			GIT_CONFIG_GLOBAL=/dev/null \
				GIT_CONFIG_SYSTEM=/dev/null \
				GIT_CONFIG_NOSYSTEM=1 \
				GIT_CONFIG_COUNT=0 \
				GIT_CONFIG_PARAMETERS="" \
				GIT_TERMINAL_PROMPT=0 \
				GIT_ALLOW_PROTOCOL=https \
				git -c http.sslVerify=true clone "$@" </dev/null
		)
	}

	install_from_source() {
		check_https_url "GG_REPO_URL" "$REPO_URL"
		command -v git >/dev/null 2>&1 || fail "git is required to install from source."
		check_node || fail "Node.js >= 22.3.0 is required to install from source."
		command -v npm >/dev/null 2>&1 || fail "npm is required to install from source."

		ensure_tmp
		src_dir="$TMP_DIR/src"
		info "Cloning $REPO_URL..."
		if [ -n "$SOURCE_REF" ]; then
			validate_source_ref "$SOURCE_REF" "invalid GG_SOURCE_REF"
			run_git_clone --depth 1 --branch "$SOURCE_REF" -- "$REPO_URL" "$src_dir" || fail "git clone failed."
		elif [ "$VERSION" != "latest" ]; then
			validate_source_ref "$VERSION" "invalid git ref"
			run_git_clone --depth 1 --branch "$VERSION" -- "$REPO_URL" "$src_dir" || fail "git clone failed."
		else
			run_git_clone --depth 1 -- "$REPO_URL" "$src_dir" || fail "git clone failed."
		fi

		info "Installing dependencies and building in $src_dir..."
		(cd "$src_dir" && npm ci --ignore-scripts --no-audit --no-fund </dev/null && npm run build </dev/null) || fail "source build failed."
		[ -f "$src_dir/dist/bin/trail.js" ] && [ -f "$src_dir/dist/bin/graft.js" ] ||
			fail "source build succeeded without dist/bin/trail.js and dist/bin/graft.js."
		if cargo --version </dev/null >/dev/null 2>&1; then
			info "Building the gg-* binaries with cargo..."
			(cd "$src_dir" && CARGO_TARGET_DIR="$TMP_DIR/cargo-target" npm run build:native </dev/null) ||
				fail "building the gg-* binaries failed; nothing was installed."
		else
			warn "cargo is not available, so 'trail docs' will not work: install a release archive, or rerun with a Rust toolchain."
		fi

		verify_staged_bundle "$src_dir" "built"

		install_bundle_and_wrappers "$src_dir"

		verify_installed_commands || fail "installed commands in $INSTALL_DIR failed verification; previous install restored."
		commit_install
		info "Installed $final_ver from source ($APP_DIR) with commands in $INSTALL_DIR."
		print_path_hint
	}

	resolve_release_base() {
		RELEASE_FOUND=0
		if [ -n "$DOWNLOAD_URL" ]; then
			check_https_url "GG_DOWNLOAD_URL" "$DOWNLOAD_URL"
			BASE_URL="${DOWNLOAD_URL%/}"
			RELEASE_FOUND=1
			return 0
		fi

		if [ "$VERSION" != "latest" ]; then
			validate_release_tag "$VERSION" "invalid release version tag"
			BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
			RELEASE_FOUND=1
			return 0
		fi

		ensure_tmp
		hdr="$TMP_DIR/latest.headers"
		if ! curl -q --proto '=https' --proto-redir '=https' --tlsv1.2 -sSI "https://github.com/${REPO}/releases/latest" </dev/null >"$hdr"; then
			fail "could not check GitHub latest release for $REPO."
		fi
		loc=$(awk 'tolower($1) == "location:" { sub(/\r$/, "", $2); print $2; exit }' "$hdr")
		case "$loc" in
		https://github.com/*/releases/tag/*)
			VERSION="${loc##*/releases/tag/}"
			VERSION="${VERSION%%/*}"
			validate_release_tag "$VERSION" "unexpected release tag from GitHub redirect"
			BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
			RELEASE_FOUND=1
			return 0
			;;
		https://github.com/*/releases | https://github.com/*/releases/)
			return 0
			;;
		esac

		api_json="$TMP_DIR/latest.json"
		api_code=$(fetch_status "https://api.github.com/repos/${REPO}/releases/latest" "$api_json") ||
			fail "could not query GitHub releases API for $REPO."
		if [ "$api_code" = "404" ]; then
			return 0
		fi
		[ "$api_code" = "200" ] || fail "GitHub releases API returned HTTP $api_code."
		VERSION=$(sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$api_json" | head -n 1)
		[ -n "$VERSION" ] || fail "could not determine latest release tag for $REPO."
		validate_release_tag "$VERSION" "unexpected release tag from GitHub API"
		BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
		RELEASE_FOUND=1
		return 0
	}

	install_from_release() {
		command -v curl >/dev/null 2>&1 || fail "curl is required."
		command -v tar >/dev/null 2>&1 || fail "tar is required."
		find_sha256_cmd
		[ -n "$SHA_TOOL" ] || fail "sha256sum or shasum is required to verify downloads."

		ensure_tmp
		sum_file="$TMP_DIR/checksums.txt"
		expected=""
		chosen_stem=""

		manifest_loaded=0
		for manifest in SHA256SUMS checksums.txt; do
			code=$(fetch_status "$BASE_URL/$manifest" "$sum_file") || fail "could not download $BASE_URL/$manifest."
			if [ "$code" = "200" ]; then
				manifest_loaded=1
				break
			fi
			[ "$code" = "404" ] || fail "could not download $BASE_URL/$manifest (HTTP $code)."
		done

		if [ "$manifest_loaded" -eq 1 ]; then
			for cand in "$TARGET" "$FALLBACK_TARGET"; do
				[ -n "$cand" ] || continue
				stem="${ASSET_PREFIX}-${cand}"
				asset="${stem}.tar.gz"
				expected=$(extract_checksum "$sum_file" "$asset" 0)
				[ "$expected" != "DUPLICATE" ] || fail "duplicate checksum entries for $asset; nothing was installed."
				if [ -n "$expected" ]; then
					chosen_stem="$stem"
					break
				fi
			done
		else
			for cand in "$TARGET" "$FALLBACK_TARGET"; do
				[ -n "$cand" ] || continue
				stem="${ASSET_PREFIX}-${cand}"
				asset="${stem}.tar.gz"
				code=$(fetch_status "$BASE_URL/${asset}.sha256" "$sum_file") || fail "could not download $BASE_URL/${asset}.sha256."
				if [ "$code" = "200" ]; then
					expected=$(extract_checksum "$sum_file" "$asset" 1)
					[ "$expected" != "DUPLICATE" ] && [ -n "$expected" ] ||
						fail "invalid checksum format in ${asset}.sha256; nothing was installed."
					chosen_stem="$stem"
					break
				fi
				[ "$code" = "404" ] || fail "could not download $BASE_URL/${asset}.sha256 (HTTP $code)."
			done
		fi

		[ -n "$chosen_stem" ] && [ -n "$expected" ] ||
			fail "no matching release checksum found at $BASE_URL for ${ASSET_PREFIX}-${TARGET}.tar.gz; nothing was installed."

		asset="${chosen_stem}.tar.gz"
		archive="$TMP_DIR/$asset"
		info "Downloading $BASE_URL/$asset..."
		code=$(fetch_status "$BASE_URL/$asset" "$archive") || fail "could not download $BASE_URL/$asset."
		[ "$code" = "200" ] || fail "could not download $BASE_URL/$asset (HTTP $code)."

		actual=$(compute_sha256 "$archive")
		[ "$expected" = "$actual" ] || fail "checksum mismatch for $asset (expected $expected, got $actual); nothing was installed."
		info "Checksum verified ($SHA_TOOL)."

		# Pre-extraction archive checks (CWE-22 path traversal and unsafe entry types).
		tar_list="$TMP_DIR/tar.list"
		tar_verbose="$TMP_DIR/tar.verbose"
		tar -tzf "$archive" </dev/null >"$tar_list" 2>/dev/null ||
			fail "failed to inspect archive $asset; nothing was installed."
		if grep -Eq '^/|(^|/)\.\.(/|$)' "$tar_list"; then
			fail "archive contains unsafe paths (absolute or directory traversal); nothing was installed."
		fi
		tar -tvzf "$archive" </dev/null >"$tar_verbose" 2>/dev/null ||
			fail "failed to inspect archive $asset; nothing was installed."
		if grep -Eq '^[^-d]' "$tar_verbose"; then
			fail "archive contains unsupported entry type (only files and directories are allowed); nothing was installed."
		fi
		if grep -Eq '^[^ ]*[sStT]' "$tar_verbose"; then
			fail "archive contains setuid, setgid or sticky entries; nothing was installed."
		fi

		extract_dir="$TMP_DIR/extract"
		mkdir -p -- "$extract_dir"
		# -o (no-same-owner in GNU tar, bsdtar and BusyBox): files belong to whoever runs this, never to the
		# archive's owner, even as root; then no file keeps a set-id bit or group or world write.
		tar -xzof "$archive" -C "$extract_dir" </dev/null || fail "failed to extract $asset; nothing was installed."
		chmod -R u-s,g-s,go-w "$extract_dir" || fail "could not set safe modes on $asset; nothing was installed."

		if [ -d "$extract_dir/$chosen_stem" ]; then
			payload="$extract_dir/$chosen_stem"
		else
			payload="$extract_dir"
		fi

		if [ -f "$payload/dist/bin/trail.js" ] && [ -f "$payload/dist/bin/graft.js" ]; then
			# Every release archive carries the binaries scripts/build-native.mjs builds; without one, its trail command refuses.
			[ -f "$payload/bin/gg-docs" ] ||
				fail "packaged bundle lacks bin/gg-docs, which 'trail docs' needs; nothing was installed."
			check_node || fail "packaged bundle requires Node.js >= 22.3.0; nothing was installed."
			verify_staged_bundle "$payload" "packaged"
			install_bundle_and_wrappers "$payload"
			verify_installed_commands || fail "installed commands in $INSTALL_DIR failed verification; previous install restored."
			commit_install
			info "Installed GrievousGreps $final_ver into $APP_DIR with commands in $INSTALL_DIR."
			print_path_hint
			return 0
		fi

		[ -f "$payload/trail" ] && [ -f "$payload/graft" ] ||
			fail "release archive is missing trail and graft executables; nothing was installed."
		staged_bins="trail graft"
		# gg-bench (rust/gg-bench) is the dev benchmark runner/scorer, not a user CLI binary.
		for extra in gg-docs gg-index gg-query; do
			if [ -f "$payload/$extra" ]; then
				staged_bins="$staged_bins $extra"
			fi
		done
		for bin in $staged_bins; do
			chmod 755 "$payload/$bin"
		done
		"$payload/trail" --version </dev/null >/dev/null 2>&1 ||
			fail "downloaded trail binary cannot run on this system; nothing was installed."
		"$payload/graft" --version </dev/null >/dev/null 2>&1 ||
			fail "downloaded graft binary cannot run on this system; nothing was installed."

		install_bins_atomically "$payload" "$staged_bins"
		verify_installed_commands || fail "installed commands in $INSTALL_DIR failed verification; previous install restored."
		installed_bins="$BIN_LIST"
		commit_install
		info "Installed $final_ver ($installed_bins) in $INSTALL_DIR."
		print_path_hint
	}

	print_path_hint() {
		case ":${PATH:-}:" in
		*":$INSTALL_DIR:"*) ;;
		*)
			info "Add $INSTALL_DIR to your PATH, for example: export PATH=\"$INSTALL_DIR:\$PATH\""
			;;
		esac
	}

	if [ "$CHECK_ONLY" -eq 1 ]; then
		run_check
	fi

	detect_platform
	if [ "$INSTALL_METHOD" = "source" ]; then
		install_from_source
		return 0
	fi

	command -v curl >/dev/null 2>&1 || fail "curl is required."
	resolve_release_base
	if [ "$RELEASE_FOUND" -eq 1 ]; then
		install_from_release
	else
		if [ "$INSTALL_METHOD" = "release" ]; then
			fail "no published GitHub release exists yet for $REPO."
		fi
		warn "No published GitHub release exists yet for $REPO; falling back to source install via git + npm."
		install_from_source
	fi
}

main "$@"
