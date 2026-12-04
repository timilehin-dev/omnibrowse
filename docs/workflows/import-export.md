# Workflow import and export

OmniBrowse stores saved workflows in Chrome local storage. The popup can export one selected workflow or all saved workflows to a JSON file, and import a previously exported JSON file.

## Export format

Exports use a versioned envelope:

```json
{
  "format": "omnibrowse-workflows",
  "version": 1,
  "exportedAt": "2026-12-04T10:00:00.000Z",
  "workflows": [
    {
      "id": "workflow-example",
      "name": "Read a page",
      "updatedAt": "2026-12-04T10:00:00.000Z",
      "steps": [
        {
          "id": "read-title",
          "label": "Extract page title",
          "action": {
            "kind": "extract",
            "field": "page-title"
          },
          "saveAs": "pageTitle"
        }
      ]
    }
  ]
}
```

The workflow steps use the same typed action schema as the workflow execution engine. The export is intended to be portable between OmniBrowse installations. Element references such as `ob-3` are page/document-specific, so a workflow using them may need review on a different website or page.

## Import validation and safety

- Only the `omnibrowse-workflows` format at version `1` is accepted.
- The file must be valid JSON and no larger than 1 MB.
- An import must contain between 1 and 100 workflows.
- Each workflow must have a unique ID, a non-empty name, a valid update date and 1 to 25 valid steps.
- Action kinds, targets, extraction fields, wait conditions, modifier keys and supported attributes are checked before saving.
- If an imported workflow ID or name conflicts with an existing workflow, OmniBrowse generates a new ID or a distinct imported name.
- Import appends workflows. It does not overwrite existing workflows.
- Imported workflows are never executed automatically. Review the steps and targets before running them.

The export format is explicitly versioned so future schema changes can be introduced without silently misreading older files.
