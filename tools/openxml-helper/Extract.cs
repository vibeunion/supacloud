using System.Globalization;
using System.Text;
using System.Text.Json.Serialization;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using Drawing = DocumentFormat.OpenXml.Drawing;
using Spreadsheet = DocumentFormat.OpenXml.Spreadsheet;
using Word = DocumentFormat.OpenXml.Wordprocessing;

namespace SupaCloud.OpenXmlHelper;

internal sealed class ExtractedTable
{
    [JsonPropertyName("name")]
    public string Name { get; set; } = "";

    [JsonPropertyName("rows")]
    public List<List<string>> Rows { get; set; } = new();
}

internal sealed class ExtractedSheet
{
    [JsonPropertyName("name")]
    public string Name { get; set; } = "";

    [JsonPropertyName("hidden")]
    public bool Hidden { get; set; }

    [JsonPropertyName("rows")]
    public List<List<string>> Rows { get; set; } = new();
}

internal sealed class ExtractedSlide
{
    [JsonPropertyName("index")]
    public int Index { get; set; }

    [JsonPropertyName("text")]
    public string Text { get; set; } = "";

    [JsonPropertyName("notes")]
    public string Notes { get; set; } = "";

    [JsonPropertyName("tables")]
    public List<ExtractedTable> Tables { get; set; } = new();
}

internal sealed class ExtractedMetadata
{
    [JsonPropertyName("creator")]
    public string Creator { get; set; } = "";

    [JsonPropertyName("lastModifiedBy")]
    public string LastModifiedBy { get; set; } = "";

    [JsonPropertyName("title")]
    public string Title { get; set; } = "";

    [JsonPropertyName("subject")]
    public string Subject { get; set; } = "";

    [JsonPropertyName("hasMacros")]
    public bool HasMacros { get; set; }

    [JsonPropertyName("externalLinks")]
    public List<string> ExternalLinks { get; set; } = new();
}

internal sealed class ExtractOutput
{
    [JsonPropertyName("format")]
    public string Format { get; set; } = "";

    [JsonPropertyName("truncated")]
    public bool Truncated { get; set; }

    [JsonPropertyName("text")]
    public string Text { get; set; } = "";

    [JsonPropertyName("tables")]
    public List<ExtractedTable> Tables { get; set; } = new();

    [JsonPropertyName("sheets")]
    public List<ExtractedSheet> Sheets { get; set; } = new();

    [JsonPropertyName("slides")]
    public List<ExtractedSlide> Slides { get; set; } = new();

    [JsonPropertyName("metadata")]
    public ExtractedMetadata Metadata { get; set; } = new();
}

internal static class Extractor
{
    private const int DefaultMaxChars = 2_000_000;
    private const int HardMaxChars = 20_000_000;
    private const int MaxSpreadsheetRowsPerSheet = 20_000;
    private const int MaxSpreadsheetColsPerRow = 256;

    public static bool TryParseArgs(string[] args, out string inputPath, out int maxChars)
    {
        inputPath = "";
        maxChars = DefaultMaxChars;
        if (args.Length is not (3 or 5) || args[0] != "extract")
        {
            return false;
        }

        string? input = null;
        int? parsedMax = null;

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
                case "--max-chars":
                    if (parsedMax is not null) return false;
                    if (!int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var n)
                        || n < 1 || n > HardMaxChars)
                    {
                        return false;
                    }
                    parsedMax = n;
                    break;
                default:
                    return false;
            }
        }

        if (input is null)
        {
            return false;
        }

        inputPath = input;
        maxChars = parsedMax ?? DefaultMaxChars;
        return true;
    }

    public static ExtractOutput Execute(string inputPath, int maxChars)
    {
        if (!File.Exists(inputPath))
        {
            throw new InvalidOperationException("input file does not exist");
        }

        var ext = Path.GetExtension(inputPath).ToLowerInvariant();
        return ext switch
        {
            ".docx" or ".docm" => ExtractDocx(inputPath, ext[1..], maxChars),
            ".xlsx" or ".xlsm" => ExtractXlsx(inputPath, ext[1..], maxChars),
            ".pptx" or ".pptm" => ExtractPptx(inputPath, ext[1..], maxChars),
            _ => throw new InvalidOperationException("only .docx/.docm, .xlsx/.xlsm and .pptx/.pptm inputs are supported"),
        };
    }

    private static ExtractOutput ExtractDocx(string path, string format, int maxChars)
    {
        using var doc = WordprocessingDocument.Open(path, false);
        var main = doc.MainDocumentPart
            ?? throw new InvalidOperationException("missing main document part");

        var textBuilder = new StringBuilder();
        var remaining = maxChars;
        var truncated = false;

        void AppendLine(string line)
        {
            if (string.IsNullOrEmpty(line)) return;
            if (remaining <= 0)
            {
                truncated = true;
                return;
            }
            if (textBuilder.Length > 0)
            {
                if (remaining > 0)
                {
                    textBuilder.Append('\n');
                    remaining--;
                }
                else
                {
                    truncated = true;
                    return;
                }
            }
            if (line.Length <= remaining)
            {
                textBuilder.Append(line);
                remaining -= line.Length;
            }
            else
            {
                textBuilder.Append(line, 0, remaining);
                remaining = 0;
                truncated = true;
            }
        }

        if (main.Document?.Body is { } body)
        {
            foreach (var p in body.Descendants<Word.Paragraph>())
            {
                AppendLine(ReadWordParagraph(p));
            }
        }
        foreach (var header in main.HeaderParts)
        {
            if (header.Header is null) continue;
            foreach (var p in header.Header.Descendants<Word.Paragraph>())
            {
                AppendLine(ReadWordParagraph(p));
            }
        }
        foreach (var footer in main.FooterParts)
        {
            if (footer.Footer is null) continue;
            foreach (var p in footer.Footer.Descendants<Word.Paragraph>())
            {
                AppendLine(ReadWordParagraph(p));
            }
        }

        var tables = new List<ExtractedTable>();
        if (main.Document?.Body is { } docBody)
        {
            var idx = 0;
            foreach (var table in docBody.Descendants<Word.Table>())
            {
                var extractedRows = new List<List<string>>();
                foreach (var row in table.Elements<Word.TableRow>())
                {
                    var cells = row.Elements<Word.TableCell>()
                        .Select(c => string.Join("\n", c.Elements<Word.Paragraph>().Select(ReadWordParagraph)))
                        .ToList();
                    extractedRows.Add(cells);
                }
                tables.Add(new ExtractedTable
                {
                    Name = $"table-{idx++}",
                    Rows = extractedRows,
                });
            }
        }

        return new ExtractOutput
        {
            Format = format,
            Truncated = truncated,
            Text = textBuilder.ToString(),
            Tables = tables,
            Metadata = BuildMetadata(doc, main.VbaProjectPart is not null),
        };
    }

    private static string ReadWordParagraph(Word.Paragraph paragraph)
    {
        var sb = new StringBuilder();
        foreach (var node in paragraph.Descendants())
        {
            switch (node)
            {
                case Word.Text t:
                    sb.Append(t.Text);
                    break;
                case Word.Break:
                    sb.Append('\n');
                    break;
                case Word.TabChar:
                    sb.Append('\t');
                    break;
            }
        }
        return sb.ToString();
    }

    private static ExtractOutput ExtractXlsx(string path, string format, int maxChars)
    {
        using var doc = SpreadsheetDocument.Open(path, false);
        var wbPart = doc.WorkbookPart
            ?? throw new InvalidOperationException("missing workbook part");
        var workbook = wbPart.Workbook
            ?? throw new InvalidOperationException("missing workbook element");

        var sharedStrings = wbPart.SharedStringTablePart?.SharedStringTable?
            .Elements<Spreadsheet.SharedStringItem>()
            .Select(item => item.InnerText)
            .ToList() ?? [];

        var sheets = new List<ExtractedSheet>();
        var textBuilder = new StringBuilder();
        var remaining = maxChars;
        var truncated = false;

        foreach (var sheet in workbook.Sheets?.Elements<Spreadsheet.Sheet>() ?? [])
        {
            var relId = sheet.Id?.Value;
            if (string.IsNullOrEmpty(relId) || wbPart.GetPartById(relId) is not WorksheetPart wsPart)
            {
                continue;
            }
            var hidden = sheet.State?.Value == Spreadsheet.SheetStateValues.Hidden
                || sheet.State?.Value == Spreadsheet.SheetStateValues.VeryHidden;

            var extractedRows = new List<List<string>>();
            var sheetData = wsPart.Worksheet?.GetFirstChild<Spreadsheet.SheetData>();
            if (sheetData is not null)
            {
                var rowCount = 0;
                foreach (var row in sheetData.Elements<Spreadsheet.Row>())
                {
                    if (rowCount >= MaxSpreadsheetRowsPerSheet)
                    {
                        truncated = true;
                        break;
                    }
                    rowCount++;

                    var rowValues = new List<string>();
                    var nextColIdx = 1;
                    foreach (var cell in row.Elements<Spreadsheet.Cell>())
                    {
                        var colIdx = ParseColumnIndex(cell.CellReference?.Value) ?? nextColIdx;
                        if (colIdx > MaxSpreadsheetColsPerRow)
                        {
                            truncated = true;
                            continue;
                        }
                        while (nextColIdx < colIdx)
                        {
                            rowValues.Add("");
                            nextColIdx++;
                        }
                        var val = ReadCellValue(cell, sharedStrings);
                        rowValues.Add(val);
                        nextColIdx = colIdx + 1;
                    }
                    extractedRows.Add(rowValues);

                    if (remaining > 0)
                    {
                        var line = string.Join("\t", rowValues);
                        if (!string.IsNullOrEmpty(line))
                        {
                            if (textBuilder.Length > 0)
                            {
                                textBuilder.Append('\n');
                                remaining--;
                            }
                            if (line.Length <= remaining)
                            {
                                textBuilder.Append(line);
                                remaining -= line.Length;
                            }
                            else
                            {
                                textBuilder.Append(line, 0, remaining);
                                remaining = 0;
                                truncated = true;
                            }
                        }
                    }
                    else
                    {
                        truncated = true;
                    }
                }
            }

            sheets.Add(new ExtractedSheet
            {
                Name = sheet.Name?.Value ?? "",
                Hidden = hidden,
                Rows = extractedRows,
            });
        }

        return new ExtractOutput
        {
            Format = format,
            Truncated = truncated,
            Text = textBuilder.ToString(),
            Sheets = sheets,
            Metadata = BuildMetadata(doc, wbPart.VbaProjectPart is not null),
        };
    }

    private static int? ParseColumnIndex(string? cellRef)
    {
        if (string.IsNullOrEmpty(cellRef)) return null;
        var index = 0;
        var hasLetters = false;
        foreach (var ch in cellRef)
        {
            if (ch is >= 'A' and <= 'Z')
            {
                hasLetters = true;
                index = (index * 26) + (ch - 'A' + 1);
            }
            else if (ch is >= 'a' and <= 'z')
            {
                hasLetters = true;
                index = (index * 26) + (ch - 'a' + 1);
            }
            else
            {
                break;
            }
        }
        return hasLetters ? index : null;
    }

    private static string ReadCellValue(Spreadsheet.Cell cell, IReadOnlyList<string> sharedStrings)
    {
        if (cell.DataType?.Value == Spreadsheet.CellValues.SharedString)
        {
            if (int.TryParse(cell.CellValue?.Text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var idx)
                && idx >= 0 && idx < sharedStrings.Count)
            {
                return sharedStrings[idx];
            }
            return "";
        }
        if (cell.DataType?.Value == Spreadsheet.CellValues.InlineString)
        {
            return cell.InlineString?.InnerText ?? "";
        }
        if (cell.DataType?.Value == Spreadsheet.CellValues.Boolean)
        {
            return cell.CellValue?.Text == "1" ? "true" : "false";
        }
        return cell.CellValue?.Text ?? cell.InnerText;
    }

    private static ExtractOutput ExtractPptx(string path, string format, int maxChars)
    {
        using var doc = PresentationDocument.Open(path, false);
        var presPart = doc.PresentationPart
            ?? throw new InvalidOperationException("missing presentation part");

        var slides = new List<ExtractedSlide>();
        var textBuilder = new StringBuilder();
        var remaining = maxChars;
        var truncated = false;

        var slideIndex = 1;
        var orderedSlideIds = presPart.Presentation?.SlideIdList?
            .Elements<DocumentFormat.OpenXml.Presentation.SlideId>()
            .Select(s => s.RelationshipId?.Value)
            .Where(id => !string.IsNullOrEmpty(id))
            .Select(id => (SlidePart)presPart.GetPartById(id!))
            .ToList() ?? presPart.SlideParts.ToList();

        foreach (var slidePart in orderedSlideIds)
        {
            var slideText = slidePart.Slide is not null
                ? ExtractDrawingText(slidePart.Slide)
                : "";
            var notesText = slidePart.NotesSlidePart?.NotesSlide is not null
                ? ExtractDrawingText(slidePart.NotesSlidePart.NotesSlide)
                : "";

            var slideTables = new List<ExtractedTable>();
            if (slidePart.Slide is not null)
            {
                var tblIdx = 0;
                foreach (var tbl in slidePart.Slide.Descendants<Drawing.Table>())
                {
                    var rows = tbl.Elements<Drawing.TableRow>()
                        .Select(r => r.Elements<Drawing.TableCell>()
                            .Select(c => string.Join("\n", c.Descendants<Drawing.Paragraph>().Select(ReadDrawingParagraph)))
                            .ToList())
                        .ToList();
                    slideTables.Add(new ExtractedTable
                    {
                        Name = $"slide-{slideIndex}-table-{tblIdx++}",
                        Rows = rows,
                    });
                }
            }

            foreach (var block in new[] { slideText, notesText })
            {
                if (string.IsNullOrEmpty(block)) continue;
                if (remaining <= 0)
                {
                    truncated = true;
                    continue;
                }
                if (textBuilder.Length > 0)
                {
                    textBuilder.Append('\n');
                    remaining--;
                }
                if (block.Length <= remaining)
                {
                    textBuilder.Append(block);
                    remaining -= block.Length;
                }
                else
                {
                    textBuilder.Append(block, 0, remaining);
                    remaining = 0;
                    truncated = true;
                }
            }

            slides.Add(new ExtractedSlide
            {
                Index = slideIndex++,
                Text = slideText,
                Notes = notesText,
                Tables = slideTables,
            });
        }

        return new ExtractOutput
        {
            Format = format,
            Truncated = truncated,
            Text = textBuilder.ToString(),
            Slides = slides,
            Metadata = BuildMetadata(doc, presPart.VbaProjectPart is not null),
        };
    }

    private static string ExtractDrawingText(OpenXmlElement container)
    {
        return string.Join(
            "\n",
            container.Descendants<Drawing.Paragraph>()
                .Select(ReadDrawingParagraph)
                .Where(s => !string.IsNullOrEmpty(s)));
    }

    private static string ReadDrawingParagraph(Drawing.Paragraph paragraph)
    {
        var sb = new StringBuilder();
        foreach (var node in paragraph.Descendants())
        {
            if (node is Drawing.Text t)
            {
                sb.Append(t.Text);
            }
            else if (node is Drawing.Break)
            {
                sb.Append('\n');
            }
        }
        return sb.ToString();
    }

    private static ExtractedMetadata BuildMetadata(OpenXmlPackage doc, bool hasMacros)
    {
        var props = doc.PackageProperties;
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

        return new ExtractedMetadata
        {
            Creator = props.Creator ?? "",
            LastModifiedBy = props.LastModifiedBy ?? "",
            Title = props.Title ?? "",
            Subject = props.Subject ?? "",
            HasMacros = hasMacros,
            ExternalLinks = links.Distinct(StringComparer.Ordinal).OrderBy(x => x, StringComparer.Ordinal).ToList(),
        };
    }
}
