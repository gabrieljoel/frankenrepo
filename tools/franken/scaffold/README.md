# scaffold

Files copied into a new project by `init`.

`vault/` is the empty knowledge vault that the claude-obsidian plugin (MIT, by AgriciDaniel) creates with its
own `init` command, kept here so a new project gets one even on a machine without the plugin. Names that
start with `dot-` are written with a leading dot in the new project (`dot-obsidian/` becomes `.obsidian/`).
The dates inside are replaced with the day the project is made. When the plugin is installed, `init` uses
the plugin instead of this copy.

`README.project.md` becomes the new project's `README.md`: `init` fills each `{{name}}` placeholder from the
project (its title, type and tier, which signers the tier needs, what `./franken check` does before the
baseline) and refuses a placeholder it does not know. `init` also copies the template's `CLAUDE.md` and gives
it the project's title as its heading and the new README's row in its ownership table.
