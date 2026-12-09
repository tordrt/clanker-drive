package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"

	"clanker-drive/internal/client"
	"clanker-drive/internal/config"
	"clanker-drive/internal/export"
)

const exportHelp = `Usage: clanker-drive export <dir> [--verify] [--json]

Export the drive with its full retained history (every version of every path, deletes
included, with their original seq, time and author) into <dir>, in the documented
clanker-drive export format: manifest.json, versions.ndjson and blobs/ (each file's bytes
stored once per SHA-256, verified on download). A path-scoped token exports only its paths.

Safe to interrupt and rerun: a rerun continues where the last run stopped, and rerunning a
finished export adds only versions written since.

Flags:
  --verify         Walk the whole history again and re-hash every blob on disk,
                   fetching any that are missing or damaged
  --json           Output JSON

Examples:
  clanker-drive export ~/drive-export
  clanker-drive export ./backup --drive work --verify
`

func cmdExport(ctx context.Context, m config.DriveMount, api *client.Client, args []string, globalJSON bool) {
	flagArgs, posArgs, subJSON := splitArgs(args, nil, map[string]bool{"verify": true}, false)
	jsonOut := globalJSON || subJSON
	fs := flag.NewFlagSet("export", flag.ExitOnError)
	verify := fs.Bool("verify", false, "Re-hash every blob and fetch missing or damaged ones")
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) != 1 || posArgs[0] == "" {
		fmt.Fprintln(os.Stderr, "usage: clanker-drive export <dir> [--verify]")
		os.Exit(2)
	}

	opts := export.Options{
		Dir:       posArgs[0],
		ServerURL: m.URL,
		Exporter:  "clanker-drive CLI v" + version,
		Verify:    *verify,
	}
	// Progress rewrites one line on a terminal; logs and pipes get only the final summary.
	if info, err := os.Stderr.Stat(); err == nil && info.Mode()&os.ModeCharDevice != 0 && !jsonOut {
		opts.Progress = func(man export.Manifest, latest int64) {
			fmt.Fprintf(os.Stderr, "\rexported %d versions, %d blobs (%s), through seq %d of %d",
				man.VersionCount, man.BlobCount, humanBytes(man.BlobBytes), man.ThroughSeq, latest)
		}
	}
	res, err := export.Run(ctx, api, opts)
	if opts.Progress != nil {
		fmt.Fprintln(os.Stderr)
	}
	if err != nil {
		if errors.Is(err, context.Canceled) {
			die(fmt.Errorf("export interrupted; rerun the same command to continue"))
		}
		die(err)
	}
	if jsonOut {
		printJSON(res)
		return
	}
	fmt.Printf("Exported %s to %s\n", m.DisplayName(), res.Dir)
	fmt.Printf("  %d versions (%d new), %d blobs (%d new, %s), complete through seq %d\n",
		res.Manifest.VersionCount, res.NewVersions, res.Manifest.BlobCount, res.NewBlobs,
		humanBytes(res.NewBytes), res.Manifest.ThroughSeq)
}
