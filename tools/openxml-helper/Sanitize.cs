using System.Text.Json;
using System.Text.Json.Serialization;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using Spreadsheet = DocumentFormat.OpenXml.Spreadsheet;
using Word = DocumentFormat.OpenXml.Wordprocessing;

namespace SupaCloud.OpenXmlHelper;

internal sealed class SanitizeSpec
{
    [JsonPropertyName("removeComments")]
    public bool? RemoveComments { get; set; }

    [JsonPropertyName("acceptRevisions")]
    public bool? AcceptRevisions { get; set; }

    [JsonPropertyName("removeHiddenSheets")]
    public bool? RemoveHiddenSheets { get; set; }

    [JsonPropertyName("removeHiddenRowsAndColumns")]
    public bool? RemoveHiddenRowsAndColumns { get; set; }

    [JsonPropertyName("scrubMetadata")]
    public bool? ScrubMetadata { get; set; }

    [JsonPropertyName("removeMacros")]
    public bool? RemoveMacros { get; set; }

    [JsonPropertyName("removeExternalLinks")]
    public bool? RemoveExternalLinks { get; set; }
}

internal sealed class SanitizeOutput
{
    [JsonPropertyName("format")]
    public string Format { get; set; } = "";

    [JsonPropertyName("commentsRemoved")]
    public int CommentsRemoved { get; set; }

    [JsonPropertyName("revisionsAccepted")]
    public int RevisionsAccepted { get; set; }

    [JsonPropertyName("hiddenSheetsFound")]
    public List<string> HiddenSheetsFound { get; set; } = new();

    [JsonPropertyName("hiddenSheetsRemoved")]
    public List<string> HiddenSheetsRemoved { get; set; } = new();

    [JsonPropertyName("hiddenRowsRemoved")]
    public int HiddenRowsRemoved { get; set; }

    [JsonPropertyName("hiddenColumnsRemoved")]
    public int HiddenColumnsRemoved { get; set; }

    [JsonPropertyName("metadataScrubbed")]
    public bool MetadataScrubbed { get; set; }

    [JsonPropertyName("macrosFound")]
    public bool MacrosFound { get; set; }

    [JsonPropertyName("macrosRemoved")]
    public bool MacrosRemoved { get; set; }

    [JsonPropertyName("externalLinksFound")]
    public List<string> ExternalLinksFound { get; set; } = new();

    [JsonPropertyName("externalLinksRemoved")]
    public int ExternalLinksRemoved { get; set; }
}

internal static class Sanitizer
{
    private readonly record struct ResolvedSanitizeOptions(
        bool RemoveComments,
        bool AcceptRevisions,
        bool RemoveHiddenSheets,
        bool RemoveHiddenRowsAndColumns,
        bool ScrubMetadata,
        bool RemoveMacros,
        bool RemoveExternalLinks);

    public static bool TryParseArgs(
        string[] args,
        out string inputPath,
        out string outputPath,
        out string? specPath)
    {
        inputPath = "";
        outputPath = "";
        specPath = null;

        if (args.Length is not (5 or 7) || args[0] != "sanitize")
        {
            return false;
        }

        string? input = null;
        string? output = null;
        string? spec = null;

        for (var i = 1; i < args.Length; i += 2)
        {
            var flag = args[i];
            var value = args[i + 1];
            if (string.IsNullOrEmpty(value) || value.StartsWith('-'))
            {
                return false;
            }
            switch (flag)
            {
                case "--input":
                    if (input is not null) return false;
                    input = value;
                    break;
                case "--output":
                    if (output is not null) return false;
                    output = value;
                    break;
                case "--spec":
                    if (spec is not null) return false;
                    spec = value;
                    break;
                default:
                    return false;
            }
        }

        if (input is null || output is null)
        {
            return false;
        }

        inputPath = input;
        outputPath = output;
        specPath = spec;
        return true;
    }

    public static SanitizeOutput Execute(string inputPath, string outputPath, string? specPath)
    {
        if (!File.Exists(inputPath))
        {
            throw new InvalidOperationException("input file does not exist");
        }

        var spec = new SanitizeSpec();
        if (!string.IsNullOrEmpty(specPath))
        {
            if (!File.Exists(specPath))
            {
                throw new InvalidOperationException("spec file does not exist");
            }
            var json = File.ReadAllText(specPath);
            spec = JsonSerializer.Deserialize(json, SpecJsonContext.Default.SanitizeSpec)
                ?? throw new InvalidOperationException("sanitize spec JSON must not be null");
        }

        var options = new ResolvedSanitizeOptions(
            RemoveComments: spec.RemoveComments ?? true,
            AcceptRevisions: spec.AcceptRevisions ?? true,
            RemoveHiddenSheets: spec.RemoveHiddenSheets ?? true,
            RemoveHiddenRowsAndColumns: spec.RemoveHiddenRowsAndColumns ?? false,
            ScrubMetadata: spec.ScrubMetadata ?? true,
            RemoveMacros: spec.RemoveMacros ?? true,
            RemoveExternalLinks: spec.RemoveExternalLinks ?? false);

        var inputExt = Path.GetExtension(inputPath).ToLowerInvariant();
        var outputExt = Path.GetExtension(outputPath).ToLowerInvariant();

        var expectedCleanExt = inputExt switch
        {
            ".docx" or ".docm" => ".docx",
            ".xlsx" or ".xlsm" => ".xlsx",
            ".pptx" or ".pptm" => ".pptx",
            _ => throw new InvalidOperationException("only .docx/.docm, .xlsx/.xlsm and .pptx/.pptm inputs are supported"),
        };

        var validOutput = options.RemoveMacros
            ? outputExt == expectedCleanExt
            : outputExt == inputExt || outputExt == expectedCleanExt;
        if (!validOutput)
        {
            throw new InvalidOperationException($"output extension must be {expectedCleanExt}");
        }

        var outputDir = Path.GetDirectoryName(Path.GetFullPath(outputPath));
        if (!string.IsNullOrEmpty(outputDir))
        {
            Directory.CreateDirectory(outputDir);
        }

        File.Copy(inputPath, outputPath, overwrite: true);

        var report = new SanitizeOutput
        {
            Format = outputExt[1..],
        };

        switch (expectedCleanExt)
        {
            case ".docx":
                SanitizeDocx(outputPath, options, report);
                break;
            case ".xlsx":
                SanitizeXlsx(outputPath, options, report);
                break;
            case ".pptx":
                SanitizePptx(outputPath, options, report);
                break;
        }

        return report;
    }

    private static void SanitizeDocx(string path, ResolvedSanitizeOptions options, SanitizeOutput report)
    {
        using var doc = WordprocessingDocument.Open(path, true);
        var main = doc.MainDocumentPart
            ?? throw new InvalidOperationException("missing main document part");

        if (main.VbaProjectPart is not null)
        {
            report.MacrosFound = true;
            if (options.RemoveMacros)
            {
                main.DeletePart(main.VbaProjectPart);
                report.MacrosRemoved = true;
            }
        }
        if (options.RemoveMacros && doc.DocumentType != WordprocessingDocumentType.Document)
        {
            doc.ChangeDocumentType(WordprocessingDocumentType.Document);
        }

        var externalUris = CollectExternalLinks(doc);
        if (main.DocumentSettingsPart?.Settings?.GetFirstChild<Word.AttachedTemplate>() is { Id.Value: { } tplRelId })
        {
            var extRel = main.DocumentSettingsPart.ExternalRelationships.FirstOrDefault(r => r.Id == tplRelId);
            if (extRel is not null)
            {
                externalUris.Add(extRel.Uri.ToString());
                if (options.RemoveExternalLinks)
                {
                    main.DocumentSettingsPart.Settings.RemoveAllChildren<Word.AttachedTemplate>();
                    main.DocumentSettingsPart.DeleteExternalRelationship(extRel);
                    main.DocumentSettingsPart.Settings.Save();
                    report.ExternalLinksRemoved++;
                }
            }
        }
        report.ExternalLinksFound = externalUris.Distinct(StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal).ToList();

        if (options.RemoveComments)
        {
            if (main.WordprocessingCommentsPart is not null)
            {
                var count = main.WordprocessingCommentsPart.Comments?.Elements<Word.Comment>().Count() ?? 0;
                report.CommentsRemoved += Math.Max(count, 1);
                main.DeletePart(main.WordprocessingCommentsPart);
            }
            if (main.WordprocessingCommentsExPart is not null)
            {
                main.DeletePart(main.WordprocessingCommentsExPart);
            }
            if (main.WordprocessingCommentsIdsPart is not null)
            {
                main.DeletePart(main.WordprocessingCommentsIdsPart);
            }
            if (main.WordCommentsExtensiblePart is not null)
            {
                main.DeletePart(main.WordCommentsExtensiblePart);
            }

            foreach (var root in EnumerateWordRoots(main))
            {
                StripWordComments(root);
            }
        }

        if (options.AcceptRevisions)
        {
            foreach (var root in EnumerateWordRoots(main))
            {
                report.RevisionsAccepted += AcceptWordRevisions(root);
            }
            if (main.DocumentSettingsPart?.Settings is { } settings)
            {
                var track = settings.Elements<Word.TrackRevisions>().ToList();
                if (track.Count > 0)
                {
                    foreach (var t in track) t.Remove();
                    settings.Save();
                    report.RevisionsAccepted += track.Count;
                }
            }
        }

        SaveWordRoots(main);

        if (options.ScrubMetadata)
        {
            ScrubPackageMetadata(doc, main.ThumbnailPart, main);
            report.MetadataScrubbed = true;
        }
    }

    private static IEnumerable<OpenXmlElement> EnumerateWordRoots(MainDocumentPart main)
    {
        if (main.Document?.Body is not null) yield return main.Document.Body;
        foreach (var h in main.HeaderParts)
        {
            if (h.Header is not null) yield return h.Header;
        }
        foreach (var f in main.FooterParts)
        {
            if (f.Footer is not null) yield return f.Footer;
        }
        if (main.FootnotesPart?.Footnotes is not null) yield return main.FootnotesPart.Footnotes;
        if (main.EndnotesPart?.Endnotes is not null) yield return main.EndnotesPart.Endnotes;
    }

    private static void SaveWordRoots(MainDocumentPart main)
    {
        main.Document?.Save();
        foreach (var h in main.HeaderParts) h.Header?.Save();
        foreach (var f in main.FooterParts) f.Footer?.Save();
        main.FootnotesPart?.Footnotes?.Save();
        main.EndnotesPart?.Endnotes?.Save();
    }

    private static void StripWordComments(OpenXmlElement root)
    {
        foreach (var el in root.Descendants<Word.CommentRangeStart>().ToList()) el.Remove();
        foreach (var el in root.Descendants<Word.CommentRangeEnd>().ToList()) el.Remove();
        foreach (var el in root.Descendants<Word.CommentReference>().ToList()) el.Remove();
    }

    private static int AcceptWordRevisions(OpenXmlElement root)
    {
        var count = 0;

        foreach (var ins in root.Descendants<Word.InsertedRun>().ToList())
        {
            var children = ins.Elements().Select(c => c.CloneNode(true)).ToList();
            foreach (var child in children)
            {
                ins.InsertBeforeSelf(child);
            }
            ins.Remove();
            count++;
        }

        foreach (var moveTo in root.Descendants<Word.MoveToRun>().ToList())
        {
            var children = moveTo.Elements().Select(c => c.CloneNode(true)).ToList();
            foreach (var child in children)
            {
                moveTo.InsertBeforeSelf(child);
            }
            moveTo.Remove();
            count++;
        }

        count += RemoveAll<Word.DeletedRun>(root);
        count += RemoveAll<Word.MoveFromRun>(root);
        count += RemoveAll<Word.MoveFromRangeStart>(root);
        count += RemoveAll<Word.MoveFromRangeEnd>(root);
        count += RemoveAll<Word.MoveToRangeStart>(root);
        count += RemoveAll<Word.MoveToRangeEnd>(root);
        count += RemoveAll<Word.RunPropertiesChange>(root);
        count += RemoveAll<Word.ParagraphPropertiesChange>(root);
        count += RemoveAll<Word.SectionPropertiesChange>(root);
        count += RemoveAll<Word.TablePropertiesChange>(root);
        count += RemoveAll<Word.TableGridChange>(root);
        count += RemoveAll<Word.TableRowPropertiesChange>(root);
        count += RemoveAll<Word.TableCellPropertiesChange>(root);
        count += RemoveAll<Word.NumberingChange>(root);
        count += RemoveAll<Word.Inserted>(root);
        count += RemoveAll<Word.Deleted>(root);

        return count;
    }

    private static int RemoveAll<T>(OpenXmlElement root) where T : OpenXmlElement
    {
        var nodes = root.Descendants<T>().ToList();
        foreach (var node in nodes)
        {
            node.Remove();
        }
        return nodes.Count;
    }

    private static void SanitizeXlsx(string path, ResolvedSanitizeOptions options, SanitizeOutput report)
    {
        using var doc = SpreadsheetDocument.Open(path, true);
        var wbPart = doc.WorkbookPart
            ?? throw new InvalidOperationException("missing workbook part");
        var workbook = wbPart.Workbook
            ?? throw new InvalidOperationException("missing workbook element");

        if (wbPart.VbaProjectPart is not null)
        {
            report.MacrosFound = true;
            if (options.RemoveMacros)
            {
                wbPart.DeletePart(wbPart.VbaProjectPart);
                report.MacrosRemoved = true;
            }
        }
        if (options.RemoveMacros && doc.DocumentType != SpreadsheetDocumentType.Workbook)
        {
            doc.ChangeDocumentType(SpreadsheetDocumentType.Workbook);
        }

        var externalUris = CollectExternalLinks(doc);
        var extParts = wbPart.ExternalWorkbookParts.ToList();
        foreach (var extPart in extParts)
        {
            foreach (var rel in extPart.ExternalRelationships)
            {
                externalUris.Add(rel.Uri.ToString());
            }
        }
        if (options.RemoveExternalLinks)
        {
            var extRefs = workbook.Elements<Spreadsheet.ExternalReferences>().ToList();
            foreach (var extRef in extRefs) extRef.Remove();
            foreach (var extPart in extParts)
            {
                wbPart.DeletePart(extPart);
                report.ExternalLinksRemoved++;
            }
        }
        report.ExternalLinksFound = externalUris.Distinct(StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal).ToList();

        if (options.AcceptRevisions)
        {
            if (wbPart.WorkbookRevisionHeaderPart is not null)
            {
                wbPart.DeletePart(wbPart.WorkbookRevisionHeaderPart);
                report.RevisionsAccepted++;
            }
            if (wbPart.WorkbookUserDataPart is not null)
            {
                wbPart.DeletePart(wbPart.WorkbookUserDataPart);
                report.RevisionsAccepted++;
            }
        }

        var sheetsContainer = workbook.Sheets;
        if (sheetsContainer is not null)
        {
            var allSheets = sheetsContainer.Elements<Spreadsheet.Sheet>().ToList();
            var hiddenSheets = allSheets
                .Where(s => s.State?.Value == Spreadsheet.SheetStateValues.Hidden
                    || s.State?.Value == Spreadsheet.SheetStateValues.VeryHidden)
                .ToList();

            foreach (var hs in hiddenSheets)
            {
                if (!string.IsNullOrEmpty(hs.Name?.Value))
                {
                    report.HiddenSheetsFound.Add(hs.Name.Value);
                }
            }

            if (options.RemoveHiddenSheets && hiddenSheets.Count > 0 && hiddenSheets.Count < allSheets.Count)
            {
                var removedSheetIndices = new HashSet<uint>();
                var removedSheetNames = new HashSet<string>(StringComparer.Ordinal);
                for (var idx = 0; idx < allSheets.Count; idx++)
                {
                    var sheet = allSheets[idx];
                    if (sheet.State?.Value == Spreadsheet.SheetStateValues.Hidden
                        || sheet.State?.Value == Spreadsheet.SheetStateValues.VeryHidden)
                    {
                        removedSheetIndices.Add((uint)idx);
                        if (!string.IsNullOrEmpty(sheet.Name?.Value))
                        {
                            removedSheetNames.Add(sheet.Name.Value);
                            report.HiddenSheetsRemoved.Add(sheet.Name.Value);
                        }
                        var relId = sheet.Id?.Value;
                        sheet.Remove();
                        if (!string.IsNullOrEmpty(relId) && wbPart.TryGetPartById(relId, out var part))
                        {
                            wbPart.DeletePart(part);
                        }
                    }
                }

                if (workbook.DefinedNames is not null)
                {
                    foreach (var dn in workbook.DefinedNames.Elements<Spreadsheet.DefinedName>().ToList())
                    {
                        var removeByLocalId = dn.LocalSheetId is not null
                            && removedSheetIndices.Contains(dn.LocalSheetId.Value);
                        var removeByText = removedSheetNames.Any(name =>
                            dn.Text.Contains($"{name}!", StringComparison.Ordinal)
                            || dn.Text.Contains($"'{name}'!", StringComparison.Ordinal));
                        if (removeByLocalId || removeByText)
                        {
                            dn.Remove();
                        }
                    }
                }
            }
        }

        foreach (var wsPart in wbPart.WorksheetParts)
        {
            if (options.RemoveComments)
            {
                var hadComments = false;
                if (wsPart.WorksheetCommentsPart is not null)
                {
                    var count = wsPart.WorksheetCommentsPart.Comments?.CommentList?.Count() ?? 0;
                    report.CommentsRemoved += Math.Max(count, 1);
                    wsPart.DeletePart(wsPart.WorksheetCommentsPart);
                    hadComments = true;
                }
                foreach (var threaded in wsPart.WorksheetThreadedCommentsParts.ToList())
                {
                    var count = threaded.ThreadedComments?.Count() ?? 0;
                    report.CommentsRemoved += Math.Max(count, 1);
                    wsPart.DeletePart(threaded);
                    hadComments = true;
                }
                if (hadComments && wsPart.Worksheet is not null)
                {
                    foreach (var legacy in wsPart.Worksheet.Elements<Spreadsheet.LegacyDrawing>().ToList())
                    {
                        legacy.Remove();
                    }
                    foreach (var vml in wsPart.VmlDrawingParts.ToList())
                    {
                        wsPart.DeletePart(vml);
                    }
                }
            }

            if (options.RemoveHiddenRowsAndColumns && wsPart.Worksheet is not null)
            {
                var sheetData = wsPart.Worksheet.GetFirstChild<Spreadsheet.SheetData>();
                if (sheetData is not null)
                {
                    foreach (var row in sheetData.Elements<Spreadsheet.Row>().ToList())
                    {
                        if (row.Hidden?.Value == true)
                        {
                            row.Remove();
                            report.HiddenRowsRemoved++;
                        }
                    }
                }
                foreach (var cols in wsPart.Worksheet.Elements<Spreadsheet.Columns>().ToList())
                {
                    foreach (var col in cols.Elements<Spreadsheet.Column>().ToList())
                    {
                        if (col.Hidden?.Value == true)
                        {
                            col.Remove();
                            report.HiddenColumnsRemoved++;
                        }
                    }
                }
            }

            wsPart.Worksheet?.Save();
        }

        workbook.Save();

        if (options.ScrubMetadata)
        {
            ScrubPackageMetadata(doc, wbPart.ThumbnailPart, wbPart);
            report.MetadataScrubbed = true;
        }
    }

    private static void SanitizePptx(string path, ResolvedSanitizeOptions options, SanitizeOutput report)
    {
        using var doc = PresentationDocument.Open(path, true);
        var presPart = doc.PresentationPart
            ?? throw new InvalidOperationException("missing presentation part");

        if (presPart.VbaProjectPart is not null)
        {
            report.MacrosFound = true;
            if (options.RemoveMacros)
            {
                presPart.DeletePart(presPart.VbaProjectPart);
                report.MacrosRemoved = true;
            }
        }
        if (options.RemoveMacros && doc.DocumentType != PresentationDocumentType.Presentation)
        {
            doc.ChangeDocumentType(PresentationDocumentType.Presentation);
        }

        report.ExternalLinksFound = CollectExternalLinks(doc)
            .Distinct(StringComparer.Ordinal)
            .OrderBy(x => x, StringComparer.Ordinal)
            .ToList();

        if (options.RemoveComments)
        {
            foreach (var slidePart in presPart.SlideParts)
            {
                if (slidePart.SlideCommentsPart is not null)
                {
                    var count = slidePart.SlideCommentsPart.CommentList?.Count() ?? 0;
                    report.CommentsRemoved += Math.Max(count, 1);
                    slidePart.DeletePart(slidePart.SlideCommentsPart);
                }
            }
            if (presPart.CommentAuthorsPart is not null)
            {
                presPart.DeletePart(presPart.CommentAuthorsPart);
            }
        }

        presPart.Presentation?.Save();

        if (options.ScrubMetadata)
        {
            ScrubPackageMetadata(doc, null, presPart);
            report.MetadataScrubbed = true;
        }
    }

    private static List<string> CollectExternalLinks(OpenXmlPackage doc)
    {
        var links = new List<string>();
        foreach (var rel in doc.ExternalRelationships)
        {
            links.Add(rel.Uri.ToString());
        }
        foreach (var part in doc.GetAllParts())
        {
            foreach (var rel in part.ExternalRelationships)
            {
                links.Add(rel.Uri.ToString());
            }
        }
        return links;
    }

    private static void ScrubPackageMetadata(
        OpenXmlPackage doc,
        ThumbnailPart? nestedThumb,
        OpenXmlPart nestedOwner)
    {
        var props = doc.PackageProperties;
        props.Creator = "";
        props.LastModifiedBy = "";
        props.Title = "";
        props.Subject = "";
        props.Keywords = "";
        props.Description = "";
        props.Category = "";
        props.ContentStatus = "";
        props.Identifier = "";
        props.Version = "";
        props.Revision = "";
        props.Created = null;
        props.Modified = null;
        props.LastPrinted = null;

        switch (doc)
        {
            case WordprocessingDocument wDoc:
                if (wDoc.ExtendedFilePropertiesPart?.Properties is { } wExt)
                {
                    ClearExtendedProperties(wExt);
                    wExt.Save();
                }
                if (wDoc.CustomFilePropertiesPart is not null) wDoc.DeletePart(wDoc.CustomFilePropertiesPart);
                if (wDoc.ThumbnailPart is not null) wDoc.DeletePart(wDoc.ThumbnailPart);
                break;
            case SpreadsheetDocument sDoc:
                if (sDoc.ExtendedFilePropertiesPart?.Properties is { } sExt)
                {
                    ClearExtendedProperties(sExt);
                    sExt.Save();
                }
                if (sDoc.CustomFilePropertiesPart is not null) sDoc.DeletePart(sDoc.CustomFilePropertiesPart);
                if (sDoc.ThumbnailPart is not null) sDoc.DeletePart(sDoc.ThumbnailPart);
                break;
            case PresentationDocument pDoc:
                if (pDoc.ExtendedFilePropertiesPart?.Properties is { } pExt)
                {
                    ClearExtendedProperties(pExt);
                    pExt.Save();
                }
                if (pDoc.CustomFilePropertiesPart is not null) pDoc.DeletePart(pDoc.CustomFilePropertiesPart);
                if (pDoc.ThumbnailPart is not null) pDoc.DeletePart(pDoc.ThumbnailPart);
                break;
        }

        if (nestedThumb is not null)
        {
            nestedOwner.DeletePart(nestedThumb);
        }
    }

    private static void ClearExtendedProperties(DocumentFormat.OpenXml.ExtendedProperties.Properties ext)
    {
        ext.Company = null;
        ext.Manager = null;
        ext.Application = null;
        ext.ApplicationVersion = null;
        ext.Template = null;
        ext.HyperlinkBase = null;
    }
}
