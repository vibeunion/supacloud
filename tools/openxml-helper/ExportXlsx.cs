using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using SpreadCheetah;
using SpreadCheetah.Styling;
using SpreadCheetah.Worksheets;

namespace SupaCloud.OpenXmlHelper;

internal sealed class ExportXlsxSpec
{
    [JsonPropertyName("sheets")]
    public List<ExportSheetSpec> Sheets { get; set; } = new();
}

internal sealed class ExportSheetSpec
{
    [JsonPropertyName("name")]
    public string Name { get; set; } = "";

    [JsonPropertyName("freezeHeader")]
    public bool? FreezeHeader { get; set; }

    [JsonPropertyName("columns")]
    public List<ExportColumnSpec>? Columns { get; set; }

    [JsonPropertyName("rows")]
    public List<List<ExportCellSpec>> Rows { get; set; } = new();
}

internal sealed class ExportColumnSpec
{
    [JsonPropertyName("header")]
    public string? Header { get; set; }

    [JsonPropertyName("width")]
    public double? Width { get; set; }
}

internal sealed class ExportCellSpec
{
    [JsonPropertyName("value")]
    public string? Value { get; set; }

    [JsonPropertyName("type")]
    public string? Type { get; set; }
}

internal sealed class ExportXlsxOutput
{
    [JsonPropertyName("sheetCount")]
    public int SheetCount { get; set; }

    [JsonPropertyName("rowCount")]
    public int RowCount { get; set; }
}

internal static class XlsxExporter
{
    private static readonly char[] InvalidSheetNameChars = [':', '\\', '/', '?', '*', '[', ']'];

    public static bool TryParseArgs(string[] args, out string specPath, out string outputPath)
    {
        specPath = "";
        outputPath = "";
        if (args.Length != 5 || args[0] != "export-xlsx")
        {
            return false;
        }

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

        if (spec is null || output is null)
        {
            return false;
        }

        specPath = spec;
        outputPath = output;
        return true;
    }

    public static async Task<ExportXlsxOutput> ExecuteAsync(string specPath, string outputPath)
    {
        if (!File.Exists(specPath))
        {
            throw new InvalidOperationException("spec file does not exist");
        }
        if (!string.Equals(Path.GetExtension(outputPath), ".xlsx", StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("output extension must be .xlsx");
        }

        var json = await File.ReadAllTextAsync(specPath);
        var spec = JsonSerializer.Deserialize(json, SpecJsonContext.Default.ExportXlsxSpec)
            ?? throw new InvalidOperationException("export-xlsx spec JSON must not be null");

        ValidateSpec(spec);

        var outputDir = Path.GetDirectoryName(Path.GetFullPath(outputPath));
        if (!string.IsNullOrEmpty(outputDir))
        {
            Directory.CreateDirectory(outputDir);
        }

        var totalRows = 0;
        await using (var stream = File.Create(outputPath))
        await using (var spreadsheet = await Spreadsheet.CreateNewAsync(stream))
        {
            var headerStyle = spreadsheet.AddStyle(new Style
            {
                Font = new Font { Bold = true },
            });

            foreach (var sheet in spec.Sheets)
            {
                var hasHeaders = sheet.Columns is not null && sheet.Columns.Any(c => !string.IsNullOrEmpty(c.Header));
                WorksheetOptions? wsOptions = null;

                if ((sheet.FreezeHeader == true && hasHeaders)
                    || (sheet.Columns is not null && sheet.Columns.Any(c => c.Width is > 0)))
                {
                    wsOptions = new WorksheetOptions();
                    if (sheet.FreezeHeader == true && hasHeaders)
                    {
                        wsOptions.FrozenRows = 1;
                    }
                    if (sheet.Columns is not null)
                    {
                        for (var cIdx = 0; cIdx < sheet.Columns.Count; cIdx++)
                        {
                            var width = sheet.Columns[cIdx].Width;
                            if (width is > 0)
                            {
                                wsOptions.Column(cIdx + 1).Width = width.Value;
                            }
                        }
                    }
                }

                await spreadsheet.StartWorksheetAsync(sheet.Name, wsOptions);

                if (hasHeaders && sheet.Columns is not null)
                {
                    var headers = sheet.Columns.Select(c => c.Header ?? "").ToArray();
                    await spreadsheet.AddHeaderRowAsync(headers, headerStyle);
                    totalRows++;
                }

                foreach (var row in sheet.Rows)
                {
                    var cells = new List<DataCell>(row.Count);
                    foreach (var cell in row)
                    {
                        cells.Add(ToDataCell(cell));
                    }
                    await spreadsheet.AddRowAsync(cells);
                    totalRows++;
                }
            }

            await spreadsheet.FinishAsync();
        }

        return new ExportXlsxOutput
        {
            SheetCount = spec.Sheets.Count,
            RowCount = totalRows,
        };
    }

    private static void ValidateSpec(ExportXlsxSpec spec)
    {
        if (spec.Sheets.Count == 0)
        {
            throw new InvalidOperationException("export-xlsx requires at least one sheet");
        }

        var seenNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var sheet in spec.Sheets)
        {
            if (string.IsNullOrWhiteSpace(sheet.Name) || sheet.Name.Length > 31
                || sheet.Name.IndexOfAny(InvalidSheetNameChars) >= 0)
            {
                throw new InvalidOperationException($"invalid worksheet name: {sheet.Name}");
            }
            if (!seenNames.Add(sheet.Name))
            {
                throw new InvalidOperationException($"duplicate worksheet name: {sheet.Name}");
            }

            if (sheet.Columns is not null)
            {
                foreach (var col in sheet.Columns)
                {
                    if (col.Width is not null && (double.IsNaN(col.Width.Value) || double.IsInfinity(col.Width.Value)
                        || col.Width.Value <= 0 || col.Width.Value > 255))
                    {
                        throw new InvalidOperationException("column width must be > 0 and <= 255");
                    }
                }
            }

            foreach (var row in sheet.Rows)
            {
                foreach (var cell in row)
                {
                    _ = ToDataCell(cell);
                }
            }
        }
    }

    private static DataCell ToDataCell(ExportCellSpec cell)
    {
        var type = cell.Type ?? (cell.Value is null ? "null" : "string");
        switch (type)
        {
            case "null":
                return new DataCell((string?)null);
            case "string":
                return new DataCell(cell.Value ?? "");
            case "number":
                if (cell.Value is null
                    || !double.TryParse(cell.Value, NumberStyles.Float, CultureInfo.InvariantCulture, out var num)
                    || double.IsNaN(num) || double.IsInfinity(num))
                {
                    throw new InvalidOperationException($"invalid numeric export cell value: {cell.Value}");
                }
                return new DataCell(num);
            case "boolean":
                if (cell.Value == "true") return new DataCell(true);
                if (cell.Value == "false") return new DataCell(false);
                throw new InvalidOperationException($"invalid boolean export cell value: {cell.Value}");
            default:
                throw new InvalidOperationException($"unsupported export cell type: {type}");
        }
    }
}
