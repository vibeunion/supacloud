using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using Drawing = DocumentFormat.OpenXml.Drawing;
using Spreadsheet = DocumentFormat.OpenXml.Spreadsheet;
using Word = DocumentFormat.OpenXml.Wordprocessing;

namespace SupaCloud.OpenXmlHelper;

internal sealed class FillSpec
{
    [JsonPropertyName("textReplacements")]
    public Dictionary<string, string>? TextReplacements { get; set; }

    [JsonPropertyName("tables")]
    public List<TableSpec>? Tables { get; set; }

    [JsonPropertyName("cells")]
    public List<CellSpec>? Cells { get; set; }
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

[JsonSourceGenerationOptions(PropertyNameCaseInsensitive = false)]
[JsonSerializable(typeof(FillSpec))]
internal sealed partial class SpecJsonContext : JsonSerializerContext
{
}

internal static partial class Program
{
    private const string UsageText =
        "usage: supacloud-openxml-helper fill --input PATH --spec PATH --output PATH";

    [GeneratedRegex(@"^([A-Z]{1,3})([1-9][0-9]{0,6})$", RegexOptions.CultureInvariant)]
    private static partial Regex CellRefRegex();

    public static int Main(string[] args)
    {
        if (args.Any(arg => arg is "--help" or "-h"))
        {
            Console.WriteLine(UsageText);
            return 0;
        }

        if (!TryParseArgs(args, out var inputPath, out var specPath, out var outputPath))
        {
            Console.Error.WriteLine(UsageText);
            return 2;
        }

        try
        {
            ExecuteFill(inputPath, specPath, outputPath);
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"fill failed: {ex.Message}");
            return 1;
        }
    }

    private static bool TryParseArgs(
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
            main.Document.Save();
        }

        foreach (var header in main.HeaderParts)
        {
            if (header.Header is not null)
            {
                ProcessDocxContainer(header.Header, spec.Tables, globalReplacements);
                header.Header.Save();
            }
        }

        foreach (var footer in main.FooterParts)
        {
            if (footer.Footer is not null)
            {
                ProcessDocxContainer(footer.Footer, spec.Tables, globalReplacements);
                footer.Footer.Save();
            }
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

    private static void ProcessDocxContainer(
        OpenXmlElement container,
        List<TableSpec>? tables,
        IReadOnlyDictionary<string, string> globalReplacements)
    {
        if (tables is not null && tables.Count > 0)
        {
            foreach (var tableSpec in tables)
            {
                foreach (var table in container.Descendants<Word.Table>().ToList())
                {
                    var rows = table.Elements<Word.TableRow>().ToList();
                    foreach (var templateRow in rows)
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
            foreach (var wsPart in wbPart.WorksheetParts)
            {
                ExpandXlsxTables(wsPart, sstPart?.SharedStringTable, spec.Tables, globalReplacements);
            }
        }

        if (globalReplacements.Count > 0)
        {
            if (sstPart?.SharedStringTable is not null)
            {
                foreach (var item in sstPart.SharedStringTable.Elements<Spreadsheet.SharedStringItem>())
                {
                    var textNodes = item.Descendants<Spreadsheet.Text>()
                        .Cast<OpenXmlLeafTextElement>()
                        .ToList();
                    ReplaceInTextElements(textNodes, globalReplacements);
                }
            }

            foreach (var wsPart in wbPart.WorksheetParts)
            {
                if (wsPart.Worksheet is null) continue;
                foreach (var cell in wsPart.Worksheet.Descendants<Spreadsheet.Cell>())
                {
                    if (cell.DataType?.Value == Spreadsheet.CellValues.InlineString &&
                        cell.InlineString is not null)
                    {
                        var textNodes = cell.InlineString.Descendants<Spreadsheet.Text>()
                            .Cast<OpenXmlLeafTextElement>()
                            .ToList();
                        ReplaceInTextElements(textNodes, globalReplacements);
                    }
                }
            }
        }

        if (spec.Cells is not null && spec.Cells.Count > 0)
        {
            ApplyXlsxCells(wbPart, spec.Cells);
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
        WorksheetPart wsPart,
        Spreadsheet.SharedStringTable? sst,
        List<TableSpec> tables,
        IReadOnlyDictionary<string, string> globalReplacements)
    {
        var sheetData = wsPart.Worksheet?.GetFirstChild<Spreadsheet.SheetData>();
        if (sheetData is null)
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
                }
                else
                {
                    var delta = rowCount - 1;
                    if (delta > 0)
                    {
                        ShiftRows(sheetData, templateRowIndex, delta);
                    }

                    OpenXmlElement anchorElement = templateRow;
                    for (var i = 0; i < rowCount; i++)
                    {
                        var cloned = (Spreadsheet.Row)templateRow.CloneNode(true);
                        var targetRowIndex = templateRowIndex + (uint)i;
                        SetRowIndexAndRefs(cloned, targetRowIndex);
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

    private static bool RowContainsAnchor(
        Spreadsheet.Row row,
        Spreadsheet.SharedStringTable? sst,
        string anchor)
    {
        foreach (var cell in row.Elements<Spreadsheet.Cell>())
        {
            var text = GetCellDisplayText(cell, sst);
            if (text.Contains(anchor, StringComparison.Ordinal))
            {
                return true;
            }
        }
        return false;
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
            SetRowIndexAndRefs(row, next);
        }
    }

    private static void SetRowIndexAndRefs(Spreadsheet.Row row, uint newRowIndex)
    {
        row.RowIndex = newRowIndex;
        var rowSuffix = newRowIndex.ToString(CultureInfo.InvariantCulture);
        foreach (var cell in row.Elements<Spreadsheet.Cell>())
        {
            var cellRef = cell.CellReference?.Value;
            if (string.IsNullOrEmpty(cellRef))
            {
                continue;
            }
            var match = CellRefRegex().Match(cellRef);
            if (match.Success)
            {
                cell.CellReference = match.Groups[1].Value + rowSuffix;
            }
        }
    }

    private static void ApplyXlsxCells(WorkbookPart wbPart, List<CellSpec> cells)
    {
        var sheets = wbPart.Workbook?.Sheets?.Elements<Spreadsheet.Sheet>().ToList()
            ?? throw new InvalidOperationException("workbook contains no sheets");
        if (sheets.Count == 0)
        {
            throw new InvalidOperationException("workbook contains no sheets");
        }

        foreach (var cellSpec in cells)
        {
            Spreadsheet.Sheet? targetSheet;
            if (string.IsNullOrEmpty(cellSpec.Sheet))
            {
                targetSheet = sheets[0];
            }
            else
            {
                targetSheet = sheets.FirstOrDefault(s =>
                    string.Equals(s.Name?.Value, cellSpec.Sheet, StringComparison.Ordinal));
            }
            if (targetSheet?.Id?.Value is null)
            {
                throw new InvalidOperationException($"sheet not found: {cellSpec.Sheet ?? "(default)"}");
            }

            var wsPart = (WorksheetPart)wbPart.GetPartById(targetSheet.Id.Value);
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
                foreach (var table in container.Descendants<Drawing.Table>().ToList())
                {
                    var rows = table.Elements<Drawing.TableRow>().ToList();
                    foreach (var templateRow in rows)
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
        foreach (var paragraph in container.Descendants<Drawing.Paragraph>())
        {
            var textNodes = paragraph.Descendants<Drawing.Text>()
                .Cast<OpenXmlLeafTextElement>()
                .ToList();
            ReplaceInTextElements(textNodes, replacements);
        }
    }
}
