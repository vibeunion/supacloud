using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using DocumentFormat.OpenXml.Validation;
using Drawing = DocumentFormat.OpenXml.Drawing;
using Pic = DocumentFormat.OpenXml.Drawing.Pictures;
using Spreadsheet = DocumentFormat.OpenXml.Spreadsheet;
using Word = DocumentFormat.OpenXml.Wordprocessing;
using Wp = DocumentFormat.OpenXml.Drawing.Wordprocessing;
using Xdr = DocumentFormat.OpenXml.Drawing.Spreadsheet;

namespace SupaCloud.OpenXmlHelper;

internal sealed class FillSpec
{
    [JsonPropertyName("textReplacements")]
    public Dictionary<string, string>? TextReplacements { get; set; }

    [JsonPropertyName("tables")]
    public List<TableSpec>? Tables { get; set; }

    [JsonPropertyName("cells")]
    public List<CellSpec>? Cells { get; set; }

    [JsonPropertyName("docxCells")]
    public List<DocxCellSpec>? DocxCells { get; set; }

    [JsonPropertyName("images")]
    public List<ImageSpec>? Images { get; set; }
}

internal sealed class TableSpec
{
    [JsonPropertyName("anchor")]
    public string Anchor { get; set; } = "";

    [JsonPropertyName("rows")]
    public List<Dictionary<string, string>> Rows { get; set; } = new();
}

internal sealed class CellSpec
{
    [JsonPropertyName("sheet")]
    public string? Sheet { get; set; }

    [JsonPropertyName("cell")]
    public string Cell { get; set; } = "";

    [JsonPropertyName("value")]
    public string Value { get; set; } = "";

    [JsonPropertyName("type")]
    public string? Type { get; set; }
}

internal sealed class DocxCellSpec
{
    [JsonPropertyName("tableIndex")]
    public int? TableIndex { get; set; }

    [JsonPropertyName("rowIndex")]
    public int RowIndex { get; set; }

    [JsonPropertyName("cellIndex")]
    public int CellIndex { get; set; }

    [JsonPropertyName("value")]
    public string Value { get; set; } = "";

    [JsonPropertyName("mode")]
    public string? Mode { get; set; }
}

internal sealed class ImageSpec
{
    [JsonPropertyName("target")]
    public string Target { get; set; } = "";

    [JsonPropertyName("dataBase64")]
    public string DataBase64 { get; set; } = "";

    [JsonPropertyName("mimeType")]
    public string MimeType { get; set; } = "";

    [JsonPropertyName("widthPx")]
    public int WidthPx { get; set; }

    [JsonPropertyName("heightPx")]
    public int HeightPx { get; set; }

    [JsonPropertyName("altText")]
    public string? AltText { get; set; }

    [JsonPropertyName("anchor")]
    public string? Anchor { get; set; }

    [JsonPropertyName("tableIndex")]
    public int? TableIndex { get; set; }

    [JsonPropertyName("rowIndex")]
    public int? RowIndex { get; set; }

    [JsonPropertyName("cellIndex")]
    public int? CellIndex { get; set; }

    [JsonPropertyName("sheet")]
    public string? Sheet { get; set; }

    [JsonPropertyName("cell")]
    public string? Cell { get; set; }

    [JsonPropertyName("toCell")]
    public string? ToCell { get; set; }
}

internal sealed class ValidateErrorItem
{
    [JsonPropertyName("path")]
    public string Path { get; set; } = "";

    [JsonPropertyName("part")]
    public string Part { get; set; } = "";

    [JsonPropertyName("description")]
    public string Description { get; set; } = "";

    [JsonPropertyName("id")]
    public string Id { get; set; } = "";
}

internal sealed class ValidateOutput
{
    [JsonPropertyName("valid")]
    public bool Valid { get; set; }

    [JsonPropertyName("format")]
    public string Format { get; set; } = "";

    [JsonPropertyName("errorCount")]
    public int ErrorCount { get; set; }

    [JsonPropertyName("errors")]
    public List<ValidateErrorItem> Errors { get; set; } = new();
}

[JsonSourceGenerationOptions(PropertyNameCaseInsensitive = false)]
[JsonSerializable(typeof(FillSpec))]
[JsonSerializable(typeof(TableSpec))]
[JsonSerializable(typeof(CellSpec))]
[JsonSerializable(typeof(DocxCellSpec))]
[JsonSerializable(typeof(ImageSpec))]
[JsonSerializable(typeof(ValidateOutput))]
[JsonSerializable(typeof(ValidateErrorItem))]
[JsonSerializable(typeof(SanitizeSpec))]
[JsonSerializable(typeof(SanitizeOutput))]
[JsonSerializable(typeof(ExtractOutput))]
[JsonSerializable(typeof(ExtractedTable))]
[JsonSerializable(typeof(ExtractedSheet))]
[JsonSerializable(typeof(ExtractedSlide))]
[JsonSerializable(typeof(ExtractedMetadata))]
[JsonSerializable(typeof(ExportXlsxSpec))]
[JsonSerializable(typeof(ExportSheetSpec))]
[JsonSerializable(typeof(ExportColumnSpec))]
[JsonSerializable(typeof(ExportCellSpec))]
[JsonSerializable(typeof(ExportXlsxOutput))]
internal sealed partial class SpecJsonContext : JsonSerializerContext
{
}

internal static partial class Program
{
    private const string UsageText =
        "usage: supacloud-openxml-helper <fill --input PATH --spec PATH --output PATH | validate --input PATH | sanitize --input PATH --output PATH [--spec PATH] | extract --input PATH [--max-chars N] | export-xlsx --spec PATH --output PATH>";
    private const int MaxImageBytes = 16 * 1024 * 1024;
    private const int MaxValidateErrors = 50;
    private const long EmusPerPixel = 9525L;

    [GeneratedRegex(@"^([A-Z]{1,3})([1-9][0-9]{0,6})$", RegexOptions.CultureInvariant)]
    private static partial Regex CellRefRegex();

    [GeneratedRegex(@"^(\$?[A-Z]{1,3})(\$?)([1-9][0-9]{0,6})$", RegexOptions.CultureInvariant)]
    private static partial Regex FormulaCellRefRegex();

    public static async Task<int> Main(string[] args)
    {
        if (args.Any(arg => arg is "--help" or "-h"))
        {
            Console.WriteLine(UsageText);
            return 0;
        }

        if (args.Length > 0 && args[0] == "validate")
        {
            if (!TryParseValidateArgs(args, out var validateInputPath))
            {
                Console.Error.WriteLine(UsageText);
                return 2;
            }
            return ExecuteValidate(validateInputPath);
        }

        if (args.Length > 0 && args[0] == "sanitize")
        {
            if (!Sanitizer.TryParseArgs(args, out var sanInput, out var sanOutput, out var sanSpec))
            {
                Console.Error.WriteLine(UsageText);
                return 2;
            }
            try
            {
                var report = Sanitizer.Execute(sanInput, sanOutput, sanSpec);
                Console.WriteLine(JsonSerializer.Serialize(report, SpecJsonContext.Default.SanitizeOutput));
                return 0;
            }
            catch (OpenXmlPackageException ex) { return ReportCommandFailure("sanitize", ex); }
            catch (JsonException ex) { return ReportCommandFailure("sanitize", ex); }
            catch (SystemException ex) { return ReportCommandFailure("sanitize", ex); }
        }

        if (args.Length > 0 && args[0] == "extract")
        {
            if (!Extractor.TryParseArgs(args, out var extInput, out var maxChars))
            {
                Console.Error.WriteLine(UsageText);
                return 2;
            }
            try
            {
                var extracted = Extractor.Execute(extInput, maxChars);
                Console.WriteLine(JsonSerializer.Serialize(extracted, SpecJsonContext.Default.ExtractOutput));
                return 0;
            }
            catch (OpenXmlPackageException ex) { return ReportCommandFailure("extract", ex); }
            catch (JsonException ex) { return ReportCommandFailure("extract", ex); }
            catch (SystemException ex) { return ReportCommandFailure("extract", ex); }
        }

        if (args.Length > 0 && args[0] == "export-xlsx")
        {
            if (!XlsxExporter.TryParseArgs(args, out var expSpec, out var expOutput))
            {
                Console.Error.WriteLine(UsageText);
                return 2;
            }
            try
            {
                var exported = await XlsxExporter.ExecuteAsync(expSpec, expOutput);
                Console.WriteLine(JsonSerializer.Serialize(exported, SpecJsonContext.Default.ExportXlsxOutput));
                return 0;
            }
            catch (OpenXmlPackageException ex) { return ReportCommandFailure("export-xlsx", ex); }
            catch (JsonException ex) { return ReportCommandFailure("export-xlsx", ex); }
            catch (SystemException ex) { return ReportCommandFailure("export-xlsx", ex); }
        }

        if (!TryParseFillArgs(args, out var inputPath, out var specPath, out var outputPath))
        {
            Console.Error.WriteLine(UsageText);
            return 2;
        }

        try
        {
            ExecuteFill(inputPath, specPath, outputPath);
            return 0;
        }
        catch (OpenXmlPackageException ex) { return ReportCommandFailure("fill", ex); }
        catch (JsonException ex) { return ReportCommandFailure("fill", ex); }
        catch (SystemException ex) { return ReportCommandFailure("fill", ex); }
    }

    private static int ReportCommandFailure(string command, Exception ex)
    {
        Console.Error.WriteLine($"{command} failed: {ex.Message}");
        return 1;
    }

    private static int ReportValidateFailure(string format, Exception ex)
    {
        var output = new ValidateOutput
        {
            Valid = false,
            Format = format,
            ErrorCount = 1,
            Errors =
            [
                new ValidateErrorItem
                {
                    Path = "/",
                    Part = "",
                    Description = ex.Message,
                    Id = "OPENXML_READ_ERROR",
                },
            ],
        };
        Console.WriteLine(JsonSerializer.Serialize(output, SpecJsonContext.Default.ValidateOutput));
        return 1;
    }

    private static bool TryParseValidateArgs(string[] args, out string inputPath)
    {
        inputPath = "";
        if (args.Length != 3 || args[0] != "validate" || args[1] != "--input")
        {
            return false;
        }
        var value = args[2];
        if (string.IsNullOrEmpty(value) || value.StartsWith('-'))
        {
            return false;
        }
        inputPath = value;
        return true;
    }

    private static bool TryParseFillArgs(
        string[] args,
        out string inputPath,
        out string specPath,
        out string outputPath)
    {
        inputPath = "";
        specPath = "";
        outputPath = "";

        if (args.Length != 7 || args[0] != "fill")
        {
            return false;
        }

        string? input = null;
        string? spec = null;
        string? output = null;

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
                case "--spec":
                    if (spec is not null) return false;
                    spec = value;
                    break;
                case "--output":
                    if (output is not null) return false;
                    output = value;
                    break;
                default:
                    return false;
            }
        }

        if (input is null || spec is null || output is null)
        {
            return false;
        }

        inputPath = input;
        specPath = spec;
        outputPath = output;
        return true;
    }

    private static int ExecuteValidate(string inputPath)
    {
        if (!File.Exists(inputPath))
        {
            Console.Error.WriteLine("input file does not exist");
            return 1;
        }

        var inputExt = Path.GetExtension(inputPath).ToLowerInvariant();
        if (inputExt is not (".docx" or ".xlsx" or ".pptx"))
        {
            Console.Error.WriteLine("only .docx, .xlsx and .pptx inputs are supported");
            return 1;
        }

        var format = inputExt[1..];
        try
        {
            using OpenXmlPackage package = inputExt switch
            {
                ".docx" => WordprocessingDocument.Open(inputPath, false),
                ".xlsx" => SpreadsheetDocument.Open(inputPath, false),
                ".pptx" => PresentationDocument.Open(inputPath, false),
                _ => throw new InvalidOperationException("unsupported format"),
            };

            var validator = new OpenXmlValidator();
            var allErrors = validator.Validate(package).ToList();
            var items = allErrors
                .Take(MaxValidateErrors)
                .Select(err => new ValidateErrorItem
                {
                    Path = err.Path?.XPath ?? "",
                    Part = err.Part?.Uri?.ToString() ?? "",
                    Description = err.Description ?? "",
                    Id = err.Id ?? "",
                })
                .ToList();

            var output = new ValidateOutput
            {
                Valid = allErrors.Count == 0,
                Format = format,
                ErrorCount = allErrors.Count,
                Errors = items,
            };
            Console.WriteLine(JsonSerializer.Serialize(output, SpecJsonContext.Default.ValidateOutput));
            return allErrors.Count == 0 ? 0 : 1;
        }
        catch (OpenXmlPackageException ex) { return ReportValidateFailure(format, ex); }
        catch (JsonException ex) { return ReportValidateFailure(format, ex); }
        catch (SystemException ex) { return ReportValidateFailure(format, ex); }
    }

    private static void ExecuteFill(string inputPath, string specPath, string outputPath)
    {
        if (!File.Exists(inputPath))
        {
            throw new InvalidOperationException("input file does not exist");
        }
        if (!File.Exists(specPath))
        {
            throw new InvalidOperationException("spec file does not exist");
        }

        var inputExt = Path.GetExtension(inputPath).ToLowerInvariant();
        var outputExt = Path.GetExtension(outputPath).ToLowerInvariant();
        if (inputExt is not (".docx" or ".xlsx" or ".pptx"))
        {
            throw new InvalidOperationException("only .docx, .xlsx and .pptx inputs are supported");
        }
        if (inputExt != outputExt)
        {
            throw new InvalidOperationException($"output extension must be {inputExt}");
        }

        var specJson = File.ReadAllText(specPath);
        var spec = JsonSerializer.Deserialize(specJson, SpecJsonContext.Default.FillSpec)
            ?? throw new InvalidOperationException("spec JSON must not be null");

        ValidateSpec(spec);

        var outputDir = Path.GetDirectoryName(Path.GetFullPath(outputPath));
        if (!string.IsNullOrEmpty(outputDir))
        {
            Directory.CreateDirectory(outputDir);
        }

        File.Copy(inputPath, outputPath, overwrite: true);

        switch (inputExt)
        {
            case ".docx":
                ProcessDocx(outputPath, spec);
                break;
            case ".xlsx":
                ProcessXlsx(outputPath, spec);
                break;
            case ".pptx":
                ProcessPptx(outputPath, spec);
                break;
        }
    }

    private static void ValidateSpec(FillSpec spec)
    {
        if (spec.TextReplacements is not null)
        {
            foreach (var pair in spec.TextReplacements)
            {
                if (string.IsNullOrEmpty(pair.Key) || pair.Value is null)
                {
                    throw new InvalidOperationException("textReplacements keys must be non-empty");
                }
            }
        }

        if (spec.Tables is not null)
        {
            foreach (var table in spec.Tables)
            {
                if (string.IsNullOrEmpty(table.Anchor))
                {
                    throw new InvalidOperationException("table anchor must be non-empty");
                }
            }
        }

        if (spec.Cells is not null)
        {
            foreach (var cell in spec.Cells)
            {
                if (!CellRefRegex().IsMatch(cell.Cell))
                {
                    throw new InvalidOperationException($"invalid cell reference: {cell.Cell}");
                }
                if (cell.Type is not (null or "string" or "number" or "boolean"))
                {
                    throw new InvalidOperationException($"unsupported cell type: {cell.Type}");
                }
            }
        }

        if (spec.DocxCells is not null)
        {
            foreach (var dc in spec.DocxCells)
            {
                if ((dc.TableIndex ?? 0) < 0 || dc.RowIndex < 0 || dc.CellIndex < 0)
                {
                    throw new InvalidOperationException("docxCells indices must be non-negative");
                }
                if (dc.Value is null)
                {
                    throw new InvalidOperationException("docxCells value must not be null");
                }
                if (dc.Mode is not (null or "replace" or "append"))
                {
                    throw new InvalidOperationException($"unsupported docxCell mode: {dc.Mode}");
                }
            }
        }

        if (spec.Images is not null)
        {
            foreach (var img in spec.Images)
            {
                if (img.WidthPx < 1 || img.WidthPx > 10_000 || img.HeightPx < 1 || img.HeightPx > 10_000)
                {
                    throw new InvalidOperationException("image dimensions must be between 1 and 10000 px");
                }
                if (img.MimeType is not ("image/png" or "image/jpeg"))
                {
                    throw new InvalidOperationException($"unsupported image mimeType: {img.MimeType}");
                }
                _ = DecodeAndValidateImageBytes(img.DataBase64, img.MimeType);
                switch (img.Target)
                {
                    case "docx-anchor":
                        if (string.IsNullOrEmpty(img.Anchor))
                        {
                            throw new InvalidOperationException("docx-anchor image requires non-empty anchor");
                        }
                        break;
                    case "docx-cell":
                        if ((img.TableIndex ?? 0) < 0 || (img.RowIndex ?? -1) < 0 || (img.CellIndex ?? -1) < 0)
                        {
                            throw new InvalidOperationException("docx-cell image requires valid table/row/cell indices");
                        }
                        break;
                    case "xlsx-cell":
                        if (string.IsNullOrEmpty(img.Cell) || !CellRefRegex().IsMatch(img.Cell))
                        {
                            throw new InvalidOperationException($"invalid xlsx-cell reference: {img.Cell}");
                        }
                        if (!string.IsNullOrEmpty(img.ToCell) && !CellRefRegex().IsMatch(img.ToCell))
                        {
                            throw new InvalidOperationException($"invalid xlsx-cell toCell reference: {img.ToCell}");
                        }
                        break;
                    default:
                        throw new InvalidOperationException($"unsupported image target: {img.Target}");
                }
            }
        }
    }

    private static byte[] DecodeAndValidateImageBytes(string dataBase64, string mimeType)
    {
        if (string.IsNullOrWhiteSpace(dataBase64))
        {
            throw new InvalidOperationException("image dataBase64 must be non-empty");
        }
        byte[] bytes;
        try
        {
            bytes = Convert.FromBase64String(dataBase64);
        }
        catch (FormatException)
        {
            throw new InvalidOperationException("image dataBase64 is not valid base64");
        }
        if (bytes.Length == 0 || bytes.Length > MaxImageBytes)
        {
            throw new InvalidOperationException("image payload exceeds allowed bounds");
        }
        if (mimeType == "image/png"
            && (bytes.Length < 8
                || bytes[0] != 0x89 || bytes[1] != 0x50 || bytes[2] != 0x4E || bytes[3] != 0x47
                || bytes[4] != 0x0D || bytes[5] != 0x0A || bytes[6] != 0x1A || bytes[7] != 0x0A))
        {
            throw new InvalidOperationException("image bytes do not match PNG signature");
        }
        else if (mimeType == "image/jpeg"
            && (bytes.Length < 3 || bytes[0] != 0xFF || bytes[1] != 0xD8 || bytes[2] != 0xFF))
        {
            throw new InvalidOperationException("image bytes do not match JPEG signature");
        }
        return bytes;
    }

    private static Dictionary<string, string> BuildGlobalReplacements(FillSpec spec)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        if (spec.TextReplacements is not null)
        {
            foreach (var (key, value) in spec.TextReplacements)
            {
                if (!string.IsNullOrEmpty(key))
                {
                    result[key] = value ?? "";
                }
            }
        }
        return result;
    }

    private static Dictionary<string, string> BuildRowReplacements(
        IReadOnlyDictionary<string, string> globalReplacements,
        string anchor,
        IReadOnlyDictionary<string, string> rowValues)
    {
        var merged = new Dictionary<string, string>(globalReplacements, StringComparer.Ordinal)
        {
            [anchor] = ""
        };
        foreach (var (key, value) in rowValues)
        {
            if (!string.IsNullOrEmpty(key))
            {
                merged[key] = value ?? "";
            }
        }
        return merged;
    }

    private readonly record struct TextMatch(int Start, int Length, string Replacement);

    private static bool ReplaceInTextElements(
        IReadOnlyList<OpenXmlLeafTextElement> nodes,
        IReadOnlyDictionary<string, string> replacements)
    {
        if (nodes.Count == 0 || replacements.Count == 0)
        {
            return false;
        }

        var keys = replacements.Keys
            .Where(k => !string.IsNullOrEmpty(k))
            .OrderByDescending(k => k.Length)
            .ToArray();
        if (keys.Length == 0)
        {
            return false;
        }

        var texts = new string[nodes.Count];
        var starts = new int[nodes.Count];
        var totalLength = 0;
        for (var i = 0; i < nodes.Count; i++)
        {
            starts[i] = totalLength;
            var text = nodes[i].Text ?? "";
            texts[i] = text;
            totalLength += text.Length;
        }

        if (totalLength == 0)
        {
            return false;
        }

        var fullText = string.Concat(texts);
        var matches = FindMatches(fullText, keys, replacements);
        if (matches.Count == 0)
        {
            return false;
        }

        for (var m = matches.Count - 1; m >= 0; m--)
        {
            var match = matches[m];
            var matchStart = match.Start;
            var matchEnd = matchStart + match.Length;

            var firstIdx = -1;
            var lastIdx = -1;
            for (var i = 0; i < nodes.Count; i++)
            {
                var nodeStart = starts[i];
                var nodeEnd = nodeStart + texts[i].Length;
                if (nodeEnd <= nodeStart)
                {
                    continue;
                }
                if (firstIdx == -1 && nodeEnd > matchStart)
                {
                    firstIdx = i;
                }
                if (nodeStart < matchEnd)
                {
                    lastIdx = i;
                }
            }

            if (firstIdx == -1 || lastIdx == -1)
            {
                continue;
            }

            var prefix = texts[firstIdx][..(matchStart - starts[firstIdx])];
            var suffix = texts[lastIdx][(matchEnd - starts[lastIdx])..];

            if (firstIdx == lastIdx)
            {
                texts[firstIdx] = prefix + match.Replacement + suffix;
            }
            else
            {
                texts[firstIdx] = prefix + match.Replacement;
                for (var k = firstIdx + 1; k < lastIdx; k++)
                {
                    texts[k] = "";
                }
                texts[lastIdx] = suffix;
            }
        }

        for (var i = 0; i < nodes.Count; i++)
        {
            var updated = texts[i];
            var node = nodes[i];
            if (node.Text != updated)
            {
                node.Text = updated;
                SetPreserveSpaceIfNeeded(node, updated);
            }
        }

        return true;
    }

    private static List<TextMatch> FindMatches(
        string fullText,
        string[] sortedKeys,
        IReadOnlyDictionary<string, string> replacements)
    {
        var matches = new List<TextMatch>();
        var pos = 0;
        while (pos < fullText.Length)
        {
            var bestStart = -1;
            string? bestKey = null;

            foreach (var key in sortedKeys)
            {
                var idx = fullText.IndexOf(key, pos, StringComparison.Ordinal);
                if (idx == -1)
                {
                    continue;
                }
                if (bestStart == -1 || idx < bestStart || (idx == bestStart && key.Length > bestKey!.Length))
                {
                    bestStart = idx;
                    bestKey = key;
                }
            }

            if (bestStart == -1 || bestKey is null)
            {
                break;
            }

            matches.Add(new TextMatch(bestStart, bestKey.Length, replacements[bestKey]));
            pos = bestStart + bestKey.Length;
        }
        return matches;
    }

    private static void SetPreserveSpaceIfNeeded(OpenXmlLeafTextElement node, string text)
    {
        var preserve = text.Length > 0 && (char.IsWhiteSpace(text[0]) || char.IsWhiteSpace(text[^1]));
        if (node is Word.Text wt)
        {
            wt.Space = preserve ? SpaceProcessingModeValues.Preserve : null;
        }
        else if (node is Spreadsheet.Text st)
        {
            st.Space = preserve ? SpaceProcessingModeValues.Preserve : null;
        }
    }

    // ---------------- Word (.docx) ----------------

    private static void ProcessDocx(string path, FillSpec spec)
    {
        using var doc = WordprocessingDocument.Open(path, true);
        var main = doc.MainDocumentPart
            ?? throw new InvalidOperationException("missing main document part");
        var globalReplacements = BuildGlobalReplacements(spec);

        if (main.Document?.Body is not null)
        {
            ProcessDocxContainer(main.Document.Body, spec.Tables, globalReplacements);
            if (spec.DocxCells is not null && spec.DocxCells.Count > 0)
            {
                ApplyDocxCells(main.Document.Body, spec.DocxCells);
            }
            if (spec.Images is not null)
            {
                ApplyDocxImages(main, spec.Images);
            }
            main.Document.Save();
        }

        foreach (var header in main.HeaderParts.Select(part => part.Header).OfType<Word.Header>())
        {
            ProcessDocxContainer(header, spec.Tables, globalReplacements);
            header.Save();
        }

        foreach (var footer in main.FooterParts.Select(part => part.Footer).OfType<Word.Footer>())
        {
            ProcessDocxContainer(footer, spec.Tables, globalReplacements);
            footer.Save();
        }

        if (main.FootnotesPart?.Footnotes is not null)
        {
            ReplaceWordParagraphs(main.FootnotesPart.Footnotes, globalReplacements);
            main.FootnotesPart.Footnotes.Save();
        }

        if (main.EndnotesPart?.Endnotes is not null)
        {
            ReplaceWordParagraphs(main.EndnotesPart.Endnotes, globalReplacements);
            main.EndnotesPart.Endnotes.Save();
        }
    }

    private static Word.TableCell LocateDocxCell(
        Word.Body body,
        int tableIndex,
        int rowIndex,
        int cellIndex)
    {
        var tables = body.Descendants<Word.Table>().ToList();
        if (tableIndex < 0 || tableIndex >= tables.Count)
        {
            throw new InvalidOperationException($"docx tableIndex out of range: {tableIndex}");
        }
        var rows = tables[tableIndex].Elements<Word.TableRow>().ToList();
        if (rowIndex < 0 || rowIndex >= rows.Count)
        {
            throw new InvalidOperationException($"docx rowIndex out of range: {rowIndex}");
        }
        var cells = rows[rowIndex].Elements<Word.TableCell>().ToList();
        if (cellIndex < 0 || cellIndex >= cells.Count)
        {
            throw new InvalidOperationException($"docx cellIndex out of range: {cellIndex}");
        }
        return cells[cellIndex];
    }

    private static void ApplyDocxCells(Word.Body body, List<DocxCellSpec> docxCells)
    {
        foreach (var cellSpec in docxCells)
        {
            var tableIndex = cellSpec.TableIndex ?? 0;
            var cell = LocateDocxCell(body, tableIndex, cellSpec.RowIndex, cellSpec.CellIndex);
            var existingParagraph = cell.Elements<Word.Paragraph>().FirstOrDefault();
            var clonedPPr = existingParagraph?.ParagraphProperties?.CloneNode(true) as Word.ParagraphProperties;
            var clonedRPr = existingParagraph?.Descendants<Word.Run>()
                .FirstOrDefault()?.RunProperties?.CloneNode(true) as Word.RunProperties;

            var content = cellSpec.Value;
            if (cellSpec.Mode == "append")
            {
                var existingText = string.Concat(
                    cell.Descendants<Word.Text>().Select(t => t.Text ?? ""));
                content = existingText + content;
            }

            foreach (var p in cell.Elements<Word.Paragraph>().ToList())
            {
                p.Remove();
            }

            var newParagraph = new Word.Paragraph();
            if (clonedPPr is not null)
            {
                newParagraph.AppendChild(clonedPPr);
            }

            var run = new Word.Run();
            if (clonedRPr is not null)
            {
                run.AppendChild(clonedRPr);
            }

            var normalized = content.Replace("\r\n", "\n", StringComparison.Ordinal)
                .Replace('\r', '\n');
            var lines = normalized.Split('\n');
            for (var i = 0; i < lines.Length; i++)
            {
                if (i > 0)
                {
                    run.AppendChild(new Word.Break());
                }
                var lineText = lines[i];
                var textNode = new Word.Text(lineText);
                SetPreserveSpaceIfNeeded(textNode, lineText);
                run.AppendChild(textNode);
            }

            newParagraph.AppendChild(run);
            cell.AppendChild(newParagraph);
        }
    }

    private static void ApplyDocxImages(MainDocumentPart main, List<ImageSpec> images)
    {
        var body = main.Document?.Body;
        if (body is null)
        {
            return;
        }

        var nextDocPrId = body.Descendants<Wp.DocProperties>()
            .Select(existing => existing.Id?.Value)
            .OfType<uint>()
            .DefaultIfEmpty(0u)
            .Max() + 1;

        var imageCounter = 0;
        foreach (var img in images)
        {
            if (img.Target is not ("docx-anchor" or "docx-cell"))
            {
                continue;
            }

            var imageBytes = DecodeAndValidateImageBytes(img.DataBase64, img.MimeType);
            var partType = img.MimeType == "image/png" ? ImagePartType.Png : ImagePartType.Jpeg;
            var imagePart = main.AddImagePart(partType);
            using (var stream = new MemoryStream(imageBytes))
            {
                imagePart.FeedData(stream);
            }
            var relId = main.GetIdOfPart(imagePart);
            var imageName = $"Picture {++imageCounter}";
            var cx = img.WidthPx * EmusPerPixel;
            var cy = img.HeightPx * EmusPerPixel;

            if (img.Target == "docx-anchor")
            {
                var anchor = img.Anchor!;
                var anchorMap = new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    [anchor] = "",
                };
                foreach (var paragraph in body.Descendants<Word.Paragraph>().ToList())
                {
                    var textNodes = paragraph.Descendants<Word.Text>()
                        .Cast<OpenXmlLeafTextElement>()
                        .ToList();
                    if (ReplaceInTextElements(textNodes, anchorMap))
                    {
                        var drawing = BuildWordDrawing(
                            relId,
                            nextDocPrId++,
                            imageName,
                            img.AltText ?? imageName,
                            cx,
                            cy);
                        paragraph.AppendChild(new Word.Run(drawing));
                    }
                }
            }
            else
            {
                var cell = LocateDocxCell(
                    body,
                    img.TableIndex ?? 0,
                    img.RowIndex ?? 0,
                    img.CellIndex ?? 0);
                var paragraph = cell.Elements<Word.Paragraph>().LastOrDefault()
                    ?? cell.AppendChild(new Word.Paragraph());
                var drawing = BuildWordDrawing(
                    relId,
                    nextDocPrId++,
                    imageName,
                    img.AltText ?? imageName,
                    cx,
                    cy);
                paragraph.AppendChild(new Word.Run(drawing));
            }
        }
    }

    private static Word.Drawing BuildWordDrawing(
        string relationshipId,
        uint docPrId,
        string name,
        string description,
        long cx,
        long cy)
    {
        return new Word.Drawing(
            new Wp.Inline(
                new Wp.Extent { Cx = cx, Cy = cy },
                new Wp.EffectExtent { LeftEdge = 0L, TopEdge = 0L, RightEdge = 0L, BottomEdge = 0L },
                new Wp.DocProperties { Id = docPrId, Name = name, Description = description },
                new Wp.NonVisualGraphicFrameDrawingProperties(
                    new Drawing.GraphicFrameLocks { NoChangeAspect = true }),
                new Drawing.Graphic(
                    new Drawing.GraphicData(
                        new Pic.Picture(
                            new Pic.NonVisualPictureProperties(
                                new Pic.NonVisualDrawingProperties { Id = 0U, Name = name },
                                new Pic.NonVisualPictureDrawingProperties()),
                            new Pic.BlipFill(
                                new Drawing.Blip
                                {
                                    Embed = relationshipId,
                                    CompressionState = Drawing.BlipCompressionValues.Print,
                                },
                                new Drawing.Stretch(new Drawing.FillRectangle())),
                            new Pic.ShapeProperties(
                                new Drawing.Transform2D(
                                    new Drawing.Offset { X = 0L, Y = 0L },
                                    new Drawing.Extents { Cx = cx, Cy = cy }),
                                new Drawing.PresetGeometry(new Drawing.AdjustValueList())
                                {
                                    Preset = Drawing.ShapeTypeValues.Rectangle,
                                }))
                    )
                    {
                        Uri = "http://schemas.openxmlformats.org/drawingml/2006/picture",
                    })
            )
            {
                DistanceFromTop = 0U,
                DistanceFromBottom = 0U,
                DistanceFromLeft = 0U,
                DistanceFromRight = 0U,
            });
    }

    private static void ProcessDocxContainer(
        OpenXmlElement container,
        List<TableSpec>? tables,
        IReadOnlyDictionary<string, string> globalReplacements)
    {
        if (tables is not null && tables.Count > 0)
        {
            foreach (var tableSpec in tables)
            {
                foreach (var templateRow in container.Descendants<Word.Table>()
                    .SelectMany(table => table.Elements<Word.TableRow>())
                    .ToList())
                {
                    var rowText = string.Concat(
                        templateRow.Descendants<Word.Text>().Select(t => t.Text ?? ""));
                    if (!rowText.Contains(tableSpec.Anchor, StringComparison.Ordinal))
                    {
                        continue;
                    }

                    foreach (var rowData in tableSpec.Rows)
                    {
                        var cloned = (Word.TableRow)templateRow.CloneNode(true);
                        var merged = BuildRowReplacements(
                            globalReplacements,
                            tableSpec.Anchor,
                            rowData);
                        ReplaceWordParagraphs(cloned, merged);
                        templateRow.InsertBeforeSelf(cloned);
                    }
                    templateRow.Remove();
                }
            }
        }

        ReplaceWordParagraphs(container, globalReplacements);
    }

    private static void ReplaceWordParagraphs(
        OpenXmlElement container,
        IReadOnlyDictionary<string, string> replacements)
    {
        if (replacements.Count == 0)
        {
            return;
        }
        foreach (var paragraph in container.Descendants<Word.Paragraph>())
        {
            var textNodes = paragraph.Descendants<Word.Text>().Cast<OpenXmlLeafTextElement>().ToList();
            ReplaceInTextElements(textNodes, replacements);
        }
    }

    // ---------------- Excel (.xlsx) ----------------

    private static void ProcessXlsx(string path, FillSpec spec)
    {
        using var doc = SpreadsheetDocument.Open(path, true);
        var wbPart = doc.WorkbookPart
            ?? throw new InvalidOperationException("missing workbook part");
        var globalReplacements = BuildGlobalReplacements(spec);
        var sstPart = wbPart.SharedStringTablePart;

        if (spec.Tables is not null && spec.Tables.Count > 0)
        {
            var sheets = wbPart.Workbook?.Sheets?.Elements<Spreadsheet.Sheet>().ToList() ?? [];
            for (var sIdx = 0; sIdx < sheets.Count; sIdx++)
            {
                var sheet = sheets[sIdx];
                if (sheet.Id?.Value is null) continue;
                var wsPart = (WorksheetPart)wbPart.GetPartById(sheet.Id.Value);
                ExpandXlsxTables(
                    wbPart,
                    wsPart,
                    sheet.Name?.Value,
                    (uint)sIdx,
                    sstPart?.SharedStringTable,
                    spec.Tables,
                    globalReplacements);
            }
        }

        if (globalReplacements.Count > 0)
        {
            if (sstPart?.SharedStringTable is not null)
            {
                foreach (var textNodes in sstPart.SharedStringTable.Elements<Spreadsheet.SharedStringItem>()
                    .Select(item => item.Descendants<Spreadsheet.Text>()
                        .Cast<OpenXmlLeafTextElement>()
                        .ToList()))
                {
                    ReplaceInTextElements(textNodes, globalReplacements);
                }
            }

            foreach (var worksheet in wbPart.WorksheetParts.Select(part => part.Worksheet).OfType<Spreadsheet.Worksheet>())
            {
                foreach (var textNodes in worksheet.Descendants<Spreadsheet.Cell>()
                    .Where(cell => cell.DataType?.Value == Spreadsheet.CellValues.InlineString && cell.InlineString is not null)
                    .Select(cell => cell.InlineString!.Descendants<Spreadsheet.Text>()
                        .Cast<OpenXmlLeafTextElement>()
                        .ToList()))
                {
                    ReplaceInTextElements(textNodes, globalReplacements);
                }
            }
        }

        if (spec.Cells is not null && spec.Cells.Count > 0)
        {
            ApplyXlsxCells(wbPart, spec.Cells);
        }

        if (spec.Images is not null)
        {
            ApplyXlsxImages(wbPart, spec.Images);
        }

        if (sstPart?.SharedStringTable is not null)
        {
            sstPart.SharedStringTable.Count =
                (uint)sstPart.SharedStringTable.Elements<Spreadsheet.SharedStringItem>().Count();
            sstPart.SharedStringTable.UniqueCount = sstPart.SharedStringTable.Count;
            sstPart.SharedStringTable.Save();
        }

        foreach (var wsPart in wbPart.WorksheetParts)
        {
            wsPart.Worksheet?.Save();
        }
        wbPart.Workbook?.Save();
    }

    private static void ExpandXlsxTables(
        WorkbookPart wbPart,
        WorksheetPart wsPart,
        string? sheetName,
        uint sheetIndex,
        Spreadsheet.SharedStringTable? sst,
        List<TableSpec> tables,
        IReadOnlyDictionary<string, string> globalReplacements)
    {
        var worksheet = wsPart.Worksheet;
        var sheetData = worksheet?.GetFirstChild<Spreadsheet.SheetData>();
        if (worksheet is null || sheetData is null)
        {
            return;
        }

        foreach (var tableSpec in tables)
        {
            var rows = sheetData.Elements<Spreadsheet.Row>().ToList();
            for (var rIdx = 0; rIdx < rows.Count; rIdx++)
            {
                var templateRow = rows[rIdx];
                if (!RowContainsAnchor(templateRow, sst, tableSpec.Anchor))
                {
                    continue;
                }

                var templateRowIndex = templateRow.RowIndex?.Value
                    ?? throw new InvalidOperationException("template row is missing rowIndex");

                var rowCount = tableSpec.Rows.Count;
                if (rowCount == 0)
                {
                    templateRow.Remove();
                    ShiftRows(sheetData, templateRowIndex, -1);
                    ShiftMergeCells(worksheet, templateRowIndex, -1, cloneTemplateRowMerges: false);
                    ShiftPrintArea(wbPart, sheetName, sheetIndex, templateRowIndex, -1);
                }
                else
                {
                    var delta = rowCount - 1;
                    if (delta > 0)
                    {
                        ShiftRows(sheetData, templateRowIndex, delta);
                        ShiftMergeCells(worksheet, templateRowIndex, delta, cloneTemplateRowMerges: true);
                        ShiftPrintArea(wbPart, sheetName, sheetIndex, templateRowIndex, delta);
                    }

                    OpenXmlElement anchorElement = templateRow;
                    for (var i = 0; i < rowCount; i++)
                    {
                        var cloned = (Spreadsheet.Row)templateRow.CloneNode(true);
                        var targetRowIndex = templateRowIndex + (uint)i;
                        SetRowIndexAndRefs(cloned, targetRowIndex, templateRowIndex, i);
                        var merged = BuildRowReplacements(
                            globalReplacements,
                            tableSpec.Anchor,
                            tableSpec.Rows[i]);
                        ReplaceXlsxRowValues(cloned, sst, merged);
                        anchorElement.InsertBeforeSelf(cloned);
                    }
                    templateRow.Remove();
                }

                // Re-scan rows in case multiple tables live on the same sheet
                rows = sheetData.Elements<Spreadsheet.Row>().ToList();
                rIdx = -1;
            }
        }
    }

    private static bool TryParseRange(
        string reference,
        out string col1,
        out uint row1,
        out string col2,
        out uint row2)
    {
        col1 = "";
        col2 = "";
        row1 = 0;
        row2 = 0;
        var parts = reference.Split(':');
        if (parts.Length != 2) return false;
        var m1 = CellRefRegex().Match(parts[0]);
        var m2 = CellRefRegex().Match(parts[1]);
        if (!m1.Success || !m2.Success) return false;
        col1 = m1.Groups[1].Value;
        row1 = uint.Parse(m1.Groups[2].Value, CultureInfo.InvariantCulture);
        col2 = m2.Groups[1].Value;
        row2 = uint.Parse(m2.Groups[2].Value, CultureInfo.InvariantCulture);
        return true;
    }

    private static void ShiftMergeCells(
        Spreadsheet.Worksheet worksheet,
        uint templateRowIndex,
        int delta,
        bool cloneTemplateRowMerges)
    {
        var mergeCells = worksheet.GetFirstChild<Spreadsheet.MergeCells>();
        if (mergeCells is null || delta == 0)
        {
            return;
        }

        var existing = mergeCells.Elements<Spreadsheet.MergeCell>().ToList();
        var toAdd = new List<Spreadsheet.MergeCell>();
        foreach (var mc in existing)
        {
            var raw = mc.Reference?.Value;
            if (string.IsNullOrEmpty(raw) || !TryParseRange(raw, out var c1, out var r1, out var c2, out var r2))
            {
                continue;
            }

            if (delta < 0)
            {
                if (r1 >= templateRowIndex && r2 <= templateRowIndex)
                {
                    mc.Remove();
                }
                else if (r1 <= templateRowIndex && r2 > templateRowIndex)
                {
                    var newR2 = (uint)((long)r2 + delta);
                    mc.Reference = $"{c1}{r1}:{c2}{newR2}";
                }
                else if (r1 > templateRowIndex)
                {
                    var newR1 = (uint)((long)r1 + delta);
                    var newR2 = (uint)((long)r2 + delta);
                    mc.Reference = $"{c1}{newR1}:{c2}{newR2}";
                }
            }
            else
            {
                if (cloneTemplateRowMerges && r1 == templateRowIndex && r2 == templateRowIndex)
                {
                    for (var i = 1; i <= delta; i++)
                    {
                        var clonedRow = templateRowIndex + (uint)i;
                        toAdd.Add(new Spreadsheet.MergeCell { Reference = $"{c1}{clonedRow}:{c2}{clonedRow}" });
                    }
                }
                else if (r1 <= templateRowIndex && r2 >= templateRowIndex)
                {
                    var newR2 = r2 + (uint)delta;
                    mc.Reference = $"{c1}{r1}:{c2}{newR2}";
                }
                else if (r1 > templateRowIndex)
                {
                    var newR1 = r1 + (uint)delta;
                    var newR2 = r2 + (uint)delta;
                    mc.Reference = $"{c1}{newR1}:{c2}{newR2}";
                }
            }
        }

        foreach (var mc in toAdd)
        {
            mergeCells.AppendChild(mc);
        }

        var count = mergeCells.Elements<Spreadsheet.MergeCell>().Count();
        if (count == 0)
        {
            mergeCells.Remove();
        }
        else
        {
            mergeCells.Count = (uint)count;
        }
    }

    private static void ShiftPrintArea(
        WorkbookPart wbPart,
        string? sheetName,
        uint sheetIndex,
        uint templateRowIndex,
        int delta)
    {
        var definedNames = wbPart.Workbook?.DefinedNames;
        if (definedNames is null || delta == 0)
        {
            return;
        }

        foreach (var dn in definedNames.Elements<Spreadsheet.DefinedName>())
        {
            if (dn.Name?.Value != "_xlnm.Print_Area")
            {
                continue;
            }
            if (dn.LocalSheetId is not null && dn.LocalSheetId.Value != sheetIndex)
            {
                continue;
            }

            var text = dn.Text;
            if (string.IsNullOrEmpty(text))
            {
                continue;
            }
            if (dn.LocalSheetId is null && !string.IsNullOrEmpty(sheetName))
            {
                var quotedPrefix = $"'{sheetName}'!";
                var plainPrefix = $"{sheetName}!";
                if (!text.Contains(quotedPrefix, StringComparison.Ordinal)
                    && !text.Contains(plainPrefix, StringComparison.Ordinal))
                {
                    continue;
                }
            }

            dn.Text = Regex.Replace(
                text,
                @"(\$?[A-Z]{1,3})(\$?)([1-9][0-9]{0,6}):(\$?[A-Z]{1,3})(\$?)([1-9][0-9]{0,6})",
                match =>
                {
                    var c1 = match.Groups[1].Value;
                    var d1 = match.Groups[2].Value;
                    var r1 = uint.Parse(match.Groups[3].Value, CultureInfo.InvariantCulture);
                    var c2 = match.Groups[4].Value;
                    var d2 = match.Groups[5].Value;
                    var r2 = uint.Parse(match.Groups[6].Value, CultureInfo.InvariantCulture);

                    if (delta > 0)
                    {
                        if (r1 > templateRowIndex) r1 += (uint)delta;
                        if (r2 >= templateRowIndex) r2 += (uint)delta;
                    }
                    else
                    {
                        if (r1 > templateRowIndex) r1 = (uint)Math.Max(1L, (long)r1 + delta);
                        if (r2 > templateRowIndex) r2 = (uint)Math.Max((long)r1, (long)r2 + delta);
                    }
                    return $"{c1}{d1}{r1}:{c2}{d2}{r2}";
                },
                RegexOptions.CultureInvariant);
        }
    }

    private static bool RowContainsAnchor(
        Spreadsheet.Row row,
        Spreadsheet.SharedStringTable? sst,
        string anchor)
    {
        return row.Elements<Spreadsheet.Cell>()
            .Any(cell => GetCellDisplayText(cell, sst).Contains(anchor, StringComparison.Ordinal));
    }

    private static string GetCellDisplayText(
        Spreadsheet.Cell cell,
        Spreadsheet.SharedStringTable? sst)
    {
        if (cell.DataType?.Value == Spreadsheet.CellValues.SharedString)
        {
            if (sst is not null &&
                int.TryParse(cell.CellValue?.Text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var idx))
            {
                var item = sst.Elements<Spreadsheet.SharedStringItem>().ElementAtOrDefault(idx);
                return item?.InnerText ?? "";
            }
            return "";
        }
        if (cell.DataType?.Value == Spreadsheet.CellValues.InlineString)
        {
            return cell.InlineString?.InnerText ?? "";
        }
        return cell.CellValue?.Text ?? "";
    }

    private static void ReplaceXlsxRowValues(
        Spreadsheet.Row row,
        Spreadsheet.SharedStringTable? sst,
        IReadOnlyDictionary<string, string> replacements)
    {
        foreach (var cell in row.Elements<Spreadsheet.Cell>())
        {
            if (cell.DataType?.Value == Spreadsheet.CellValues.SharedString &&
                sst is not null &&
                int.TryParse(cell.CellValue?.Text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var idx))
            {
                var origItem = sst.Elements<Spreadsheet.SharedStringItem>().ElementAtOrDefault(idx);
                if (origItem is null)
                {
                    continue;
                }
                var clonedItem = (Spreadsheet.SharedStringItem)origItem.CloneNode(true);
                var textNodes = clonedItem.Descendants<Spreadsheet.Text>()
                    .Cast<OpenXmlLeafTextElement>()
                    .ToList();
                if (ReplaceInTextElements(textNodes, replacements))
                {
                    sst.AppendChild(clonedItem);
                    var newIndex = sst.Elements<Spreadsheet.SharedStringItem>().Count() - 1;
                    cell.CellValue = new Spreadsheet.CellValue(
                        newIndex.ToString(CultureInfo.InvariantCulture));
                }
            }
            else if (cell.DataType?.Value == Spreadsheet.CellValues.InlineString &&
                     cell.InlineString is not null)
            {
                var textNodes = cell.InlineString.Descendants<Spreadsheet.Text>()
                    .Cast<OpenXmlLeafTextElement>()
                    .ToList();
                ReplaceInTextElements(textNodes, replacements);
            }
            else if (cell.DataType?.Value == Spreadsheet.CellValues.String &&
                     cell.CellValue is not null)
            {
                var orig = cell.CellValue.Text ?? "";
                var updated = ReplacePlainString(orig, replacements);
                if (updated != orig)
                {
                    cell.CellValue = new Spreadsheet.CellValue(updated);
                }
            }
        }
    }

    private static string ReplacePlainString(
        string input,
        IReadOnlyDictionary<string, string> replacements)
    {
        if (string.IsNullOrEmpty(input) || replacements.Count == 0)
        {
            return input;
        }
        var keys = replacements.Keys
            .Where(k => !string.IsNullOrEmpty(k))
            .OrderByDescending(k => k.Length)
            .ToArray();
        var matches = FindMatches(input, keys, replacements);
        if (matches.Count == 0)
        {
            return input;
        }
        var current = input;
        for (var i = matches.Count - 1; i >= 0; i--)
        {
            var m = matches[i];
            current = string.Concat(
                current.AsSpan(0, m.Start),
                m.Replacement,
                current.AsSpan(m.Start + m.Length));
        }
        return current;
    }

    private static void ShiftRows(Spreadsheet.SheetData sheetData, uint afterRowIndex, int delta)
    {
        if (delta == 0)
        {
            return;
        }
        var targetRows = sheetData.Elements<Spreadsheet.Row>()
            .Where(r => (r.RowIndex?.Value ?? 0) > afterRowIndex)
            .ToList();
        if (delta > 0)
        {
            targetRows.Reverse();
        }
        foreach (var row in targetRows)
        {
            var current = row.RowIndex!.Value;
            var next = (uint)((long)current + delta);
            SetRowIndexAndRefs(row, next, afterRowIndex, delta, onlyStrictlyAfter: true);
        }
    }

    private static void SetRowIndexAndRefs(
        Spreadsheet.Row row,
        uint newRowIndex,
        uint thresholdRowIndex,
        int formulaDelta,
        bool onlyStrictlyAfter = false)
    {
        row.RowIndex = newRowIndex;
        var rowSuffix = newRowIndex.ToString(CultureInfo.InvariantCulture);
        foreach (var cell in row.Elements<Spreadsheet.Cell>())
        {
            var cellRef = cell.CellReference?.Value;
            if (!string.IsNullOrEmpty(cellRef))
            {
                var match = CellRefRegex().Match(cellRef);
                if (match.Success)
                {
                    cell.CellReference = match.Groups[1].Value + rowSuffix;
                }
            }

            if (formulaDelta != 0 && cell.CellFormula is not null && !string.IsNullOrEmpty(cell.CellFormula.Text))
            {
                cell.CellFormula.Text = ShiftFormulaRefs(
                    cell.CellFormula.Text,
                    thresholdRowIndex,
                    formulaDelta,
                    onlyStrictlyAfter);
                cell.CellValue?.Remove();
            }
        }
    }

    private static string ShiftFormulaRefs(
        string formula,
        uint thresholdRowIndex,
        int delta,
        bool onlyStrictlyAfter)
    {
        // Rewrite cell references outside double-quoted string literals and single-quoted sheet names.
        var result = new System.Text.StringBuilder(formula.Length);
        var i = 0;
        while (i < formula.Length)
        {
            var ch = formula[i];
            if (ch == '"' || ch == '\'')
            {
                var quote = ch;
                result.Append(ch);
                i++;
                while (i < formula.Length)
                {
                    result.Append(formula[i]);
                    if (formula[i] == quote)
                    {
                        if (i + 1 < formula.Length && formula[i + 1] == quote)
                        {
                            result.Append(formula[i + 1]);
                            i += 2;
                            continue;
                        }
                        i++;
                        break;
                    }
                    i++;
                }
                continue;
            }

            if (ch == '$' || (ch >= 'A' && ch <= 'Z'))
            {
                var start = i;
                while (i < formula.Length && (formula[i] == '$' || char.IsAsciiLetterUpper(formula[i]) || char.IsAsciiDigit(formula[i])))
                {
                    i++;
                }
                var token = formula[start..i];
                var precededByIdent = start > 0 && (char.IsAsciiLetterOrDigit(formula[start - 1]) || formula[start - 1] == '_');
                var followedByParen = i < formula.Length && formula[i] == '(';
                var m = !precededByIdent && !followedByParen ? FormulaCellRefRegex().Match(token) : Match.Empty;
                if (m.Success && string.IsNullOrEmpty(m.Groups[2].Value))
                {
                    var rowNum = uint.Parse(m.Groups[3].Value, CultureInfo.InvariantCulture);
                    var shouldShift = onlyStrictlyAfter
                        ? rowNum > thresholdRowIndex
                        : rowNum == thresholdRowIndex;
                    if (shouldShift)
                    {
                        var nextRow = (uint)Math.Max(1L, (long)rowNum + delta);
                        result.Append(m.Groups[1].Value);
                        result.Append(nextRow.ToString(CultureInfo.InvariantCulture));
                        continue;
                    }
                }
                result.Append(token);
                continue;
            }

            result.Append(ch);
            i++;
        }
        return result.ToString();
    }

    private static WorksheetPart ResolveWorksheetPart(WorkbookPart wbPart, string? sheetName)
    {
        var sheets = wbPart.Workbook?.Sheets?.Elements<Spreadsheet.Sheet>().ToList()
            ?? throw new InvalidOperationException("workbook contains no sheets");
        if (sheets.Count == 0)
        {
            throw new InvalidOperationException("workbook contains no sheets");
        }

        Spreadsheet.Sheet? targetSheet = string.IsNullOrEmpty(sheetName)
            ? sheets[0]
            : sheets.FirstOrDefault(s =>
                string.Equals(s.Name?.Value, sheetName, StringComparison.Ordinal));
        if (targetSheet?.Id?.Value is null)
        {
            throw new InvalidOperationException($"sheet not found: {sheetName ?? "(default)"}");
        }
        return (WorksheetPart)wbPart.GetPartById(targetSheet.Id.Value);
    }

    private static void ApplyXlsxCells(WorkbookPart wbPart, List<CellSpec> cells)
    {
        foreach (var cellSpec in cells)
        {
            var wsPart = ResolveWorksheetPart(wbPart, cellSpec.Sheet);
            var worksheet = wsPart.Worksheet
                ?? throw new InvalidOperationException($"worksheet is empty: {cellSpec.Sheet ?? "(default)"}");
            var sheetData = worksheet.GetFirstChild<Spreadsheet.SheetData>()
                ?? worksheet.AppendChild(new Spreadsheet.SheetData());

            var match = CellRefRegex().Match(cellSpec.Cell);
            if (!match.Success)
            {
                throw new InvalidOperationException($"invalid cell reference: {cellSpec.Cell}");
            }
            var colIndex = ColumnNameToIndex(match.Groups[1].Value);
            var rowIndex = uint.Parse(match.Groups[2].Value, CultureInfo.InvariantCulture);

            var row = FindOrInsertRow(sheetData, rowIndex);
            var cell = FindOrInsertCell(row, cellSpec.Cell, colIndex);
            cell.CellFormula?.Remove();

            switch (cellSpec.Type ?? "string")
            {
                case "number":
                    if (!double.TryParse(
                        cellSpec.Value,
                        NumberStyles.Float,
                        CultureInfo.InvariantCulture,
                        out _))
                    {
                        throw new InvalidOperationException(
                            $"invalid numeric cell value for {cellSpec.Cell}");
                    }
                    cell.DataType = Spreadsheet.CellValues.Number;
                    cell.InlineString = null;
                    cell.CellValue = new Spreadsheet.CellValue(cellSpec.Value);
                    break;

                case "boolean":
                    var boolVal = cellSpec.Value switch
                    {
                        "true" or "1" => "1",
                        "false" or "0" => "0",
                        _ => throw new InvalidOperationException(
                            $"invalid boolean cell value for {cellSpec.Cell}"),
                    };
                    cell.DataType = Spreadsheet.CellValues.Boolean;
                    cell.InlineString = null;
                    cell.CellValue = new Spreadsheet.CellValue(boolVal);
                    break;

                default:
                    cell.DataType = Spreadsheet.CellValues.InlineString;
                    cell.CellValue = null;
                    var textNode = new Spreadsheet.Text(cellSpec.Value);
                    SetPreserveSpaceIfNeeded(textNode, cellSpec.Value);
                    cell.InlineString = new Spreadsheet.InlineString(textNode);
                    break;
            }
        }
    }

    private static void ApplyXlsxImages(WorkbookPart wbPart, List<ImageSpec> images)
    {
        var imageCounter = 0;
        foreach (var img in images)
        {
            if (img.Target != "xlsx-cell")
            {
                continue;
            }

            var wsPart = ResolveWorksheetPart(wbPart, img.Sheet);
            var worksheet = wsPart.Worksheet
                ?? throw new InvalidOperationException($"worksheet is empty: {img.Sheet ?? "(default)"}");

            var drawingsPart = wsPart.DrawingsPart;
            if (drawingsPart is null)
            {
                drawingsPart = wsPart.AddNewPart<DrawingsPart>();
                drawingsPart.WorksheetDrawing = new Xdr.WorksheetDrawing();
            }
            drawingsPart.WorksheetDrawing ??= new Xdr.WorksheetDrawing();

            var drawingRelId = wsPart.GetIdOfPart(drawingsPart);
            if (!worksheet.Elements<Spreadsheet.Drawing>().Any(d => d.Id?.Value == drawingRelId))
            {
                InsertWorksheetDrawingElement(worksheet, new Spreadsheet.Drawing { Id = drawingRelId });
            }

            var imageBytes = DecodeAndValidateImageBytes(img.DataBase64, img.MimeType);
            var partType = img.MimeType == "image/png" ? ImagePartType.Png : ImagePartType.Jpeg;
            var imagePart = drawingsPart.AddImagePart(partType);
            using (var stream = new MemoryStream(imageBytes))
            {
                imagePart.FeedData(stream);
            }
            var imageRelId = drawingsPart.GetIdOfPart(imagePart);

            var nextId = drawingsPart.WorksheetDrawing.Descendants<Xdr.NonVisualDrawingProperties>()
                .Select(existing => existing.Id?.Value)
                .OfType<uint>()
                .DefaultIfEmpty(0u)
                .Max() + 1;

            var fromMatch = CellRefRegex().Match(img.Cell!);
            var fromCol = ColumnNameToIndex(fromMatch.Groups[1].Value) - 1;
            var fromRow = int.Parse(fromMatch.Groups[2].Value, CultureInfo.InvariantCulture) - 1;
            var cx = img.WidthPx * EmusPerPixel;
            var cy = img.HeightPx * EmusPerPixel;
            var name = $"Picture {++imageCounter}";
            var description = img.AltText ?? name;

            var picture = new Xdr.Picture(
                new Xdr.NonVisualPictureProperties(
                    new Xdr.NonVisualDrawingProperties { Id = nextId, Name = name, Description = description },
                    new Xdr.NonVisualPictureDrawingProperties(
                        new Drawing.PictureLocks { NoChangeAspect = true })),
                new Xdr.BlipFill(
                    new Drawing.Blip
                    {
                        Embed = imageRelId,
                        CompressionState = Drawing.BlipCompressionValues.Print,
                    },
                    new Drawing.Stretch(new Drawing.FillRectangle())),
                new Xdr.ShapeProperties(
                    new Drawing.Transform2D(
                        new Drawing.Offset { X = 0L, Y = 0L },
                        new Drawing.Extents { Cx = cx, Cy = cy }),
                    new Drawing.PresetGeometry(new Drawing.AdjustValueList())
                    {
                        Preset = Drawing.ShapeTypeValues.Rectangle,
                    }));

            if (!string.IsNullOrEmpty(img.ToCell))
            {
                var toMatch = CellRefRegex().Match(img.ToCell);
                var toCol = ColumnNameToIndex(toMatch.Groups[1].Value) - 1;
                var toRow = int.Parse(toMatch.Groups[2].Value, CultureInfo.InvariantCulture) - 1;
                drawingsPart.WorksheetDrawing.AppendChild(
                    new Xdr.TwoCellAnchor(
                        new Xdr.FromMarker(
                            new Xdr.ColumnId(fromCol.ToString(CultureInfo.InvariantCulture)),
                            new Xdr.ColumnOffset("0"),
                            new Xdr.RowId(fromRow.ToString(CultureInfo.InvariantCulture)),
                            new Xdr.RowOffset("0")),
                        new Xdr.ToMarker(
                            new Xdr.ColumnId(toCol.ToString(CultureInfo.InvariantCulture)),
                            new Xdr.ColumnOffset("0"),
                            new Xdr.RowId(toRow.ToString(CultureInfo.InvariantCulture)),
                            new Xdr.RowOffset("0")),
                        picture,
                        new Xdr.ClientData()));
            }
            else
            {
                drawingsPart.WorksheetDrawing.AppendChild(
                    new Xdr.OneCellAnchor(
                        new Xdr.FromMarker(
                            new Xdr.ColumnId(fromCol.ToString(CultureInfo.InvariantCulture)),
                            new Xdr.ColumnOffset("0"),
                            new Xdr.RowId(fromRow.ToString(CultureInfo.InvariantCulture)),
                            new Xdr.RowOffset("0")),
                        new Xdr.Extent { Cx = cx, Cy = cy },
                        picture,
                        new Xdr.ClientData()));
            }

            drawingsPart.WorksheetDrawing.Save();
        }
    }

    private static void InsertWorksheetDrawingElement(
        Spreadsheet.Worksheet worksheet,
        Spreadsheet.Drawing drawingElement)
    {
        // Maintain strict ECMA-376 CT_Worksheet child order so OpenXmlValidator passes.
        var afterDrawingElements = new HashSet<string>(StringComparer.Ordinal)
        {
            "drawingHF",
            "picture",
            "oleObjects",
            "controls",
            "webPublishItems",
            "tableParts",
            "extLst",
        };
        var refChild = worksheet.ChildElements
            .FirstOrDefault(child => afterDrawingElements.Contains(child.LocalName));
        if (refChild is not null)
        {
            worksheet.InsertBefore(drawingElement, refChild);
        }
        else
        {
            worksheet.AppendChild(drawingElement);
        }
    }

    private static Spreadsheet.Row FindOrInsertRow(Spreadsheet.SheetData sheetData, uint rowIndex)
    {
        Spreadsheet.Row? refRow = null;
        foreach (var existing in sheetData.Elements<Spreadsheet.Row>())
        {
            var idx = existing.RowIndex?.Value ?? 0;
            if (idx == rowIndex)
            {
                return existing;
            }
            if (idx > rowIndex)
            {
                refRow = existing;
                break;
            }
        }

        var newRow = new Spreadsheet.Row { RowIndex = rowIndex };
        if (refRow is not null)
        {
            return sheetData.InsertBefore(newRow, refRow);
        }
        return sheetData.AppendChild(newRow);
    }

    private static Spreadsheet.Cell FindOrInsertCell(
        Spreadsheet.Row row,
        string cellRef,
        int targetColIndex)
    {
        Spreadsheet.Cell? refCell = null;
        foreach (var existing in row.Elements<Spreadsheet.Cell>())
        {
            var existingRef = existing.CellReference?.Value;
            if (string.Equals(existingRef, cellRef, StringComparison.Ordinal))
            {
                return existing;
            }
            if (!string.IsNullOrEmpty(existingRef))
            {
                var m = CellRefRegex().Match(existingRef);
                if (m.Success && ColumnNameToIndex(m.Groups[1].Value) > targetColIndex)
                {
                    refCell = existing;
                    break;
                }
            }
        }

        var newCell = new Spreadsheet.Cell { CellReference = cellRef };
        if (refCell is not null)
        {
            return row.InsertBefore(newCell, refCell);
        }
        return row.AppendChild(newCell);
    }

    private static int ColumnNameToIndex(string colName)
    {
        var index = 0;
        foreach (var ch in colName)
        {
            index = (index * 26) + (ch - 'A' + 1);
        }
        return index;
    }

    // ---------------- PowerPoint (.pptx) ----------------

    private static void ProcessPptx(string path, FillSpec spec)
    {
        using var doc = PresentationDocument.Open(path, true);
        var presPart = doc.PresentationPart
            ?? throw new InvalidOperationException("missing presentation part");
        var globalReplacements = BuildGlobalReplacements(spec);

        foreach (var slidePart in presPart.SlideParts)
        {
            if (slidePart.Slide is not null)
            {
                ProcessPptxContainer(slidePart.Slide, spec.Tables, globalReplacements);
                slidePart.Slide.Save();
            }

            if (slidePart.NotesSlidePart?.NotesSlide is not null)
            {
                ProcessPptxContainer(
                    slidePart.NotesSlidePart.NotesSlide,
                    spec.Tables,
                    globalReplacements);
                slidePart.NotesSlidePart.NotesSlide.Save();
            }
        }
    }

    private static void ProcessPptxContainer(
        OpenXmlElement container,
        List<TableSpec>? tables,
        IReadOnlyDictionary<string, string> globalReplacements)
    {
        if (tables is not null && tables.Count > 0)
        {
            foreach (var tableSpec in tables)
            {
                foreach (var templateRow in container.Descendants<Drawing.Table>()
                    .SelectMany(table => table.Elements<Drawing.TableRow>())
                    .ToList())
                {
                    var rowText = string.Concat(
                        templateRow.Descendants<Drawing.Text>().Select(t => t.Text ?? ""));
                    if (!rowText.Contains(tableSpec.Anchor, StringComparison.Ordinal))
                    {
                        continue;
                    }

                    foreach (var rowData in tableSpec.Rows)
                    {
                        var cloned = (Drawing.TableRow)templateRow.CloneNode(true);
                        var merged = BuildRowReplacements(
                            globalReplacements,
                            tableSpec.Anchor,
                            rowData);
                        ReplaceDrawingParagraphs(cloned, merged);
                        templateRow.InsertBeforeSelf(cloned);
                    }
                    templateRow.Remove();
                }
            }
        }

        ReplaceDrawingParagraphs(container, globalReplacements);
    }

    private static void ReplaceDrawingParagraphs(
        OpenXmlElement container,
        IReadOnlyDictionary<string, string> replacements)
    {
        if (replacements.Count == 0)
        {
            return;
        }
        foreach (var textNodes in container.Descendants<Drawing.Paragraph>()
            .Select(paragraph => paragraph.Descendants<Drawing.Text>()
                .Cast<OpenXmlLeafTextElement>()
                .ToList()))
        {
            ReplaceInTextElements(textNodes, replacements);
        }
    }
}
