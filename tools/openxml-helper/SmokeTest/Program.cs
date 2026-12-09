using System.Diagnostics;
using System.Text.Json;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using DocumentFormat.OpenXml.Validation;
using Drawing = DocumentFormat.OpenXml.Drawing;
using Presentation = DocumentFormat.OpenXml.Presentation;
using Spreadsheet = DocumentFormat.OpenXml.Spreadsheet;
using Word = DocumentFormat.OpenXml.Wordprocessing;

const string TinyPngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y6mAAAAAElFTkSuQmCC";

if (args.Length != 1 || string.IsNullOrWhiteSpace(args[0]))
{
    Console.Error.WriteLine("usage: SmokeTest <path-to-supacloud-openxml-helper>");
    return 2;
}

var helperBin = Path.GetFullPath(args[0]);
if (!File.Exists(helperBin))
{
    Console.Error.WriteLine($"helper binary not found: {helperBin}");
    return 1;
}

var tempDir = Directory.CreateTempSubdirectory("supacloud-openxml-smoke-");
try
{
    TestDocx(helperBin, tempDir.FullName);
    TestXlsx(helperBin, tempDir.FullName);
    TestPptx(helperBin, tempDir.FullName);
    TestValidateInvalid(helperBin, tempDir.FullName);
    TestSanitizeDocxAndXlsx(helperBin, tempDir.FullName);
    TestExtractDocxXlsxPptx(helperBin, tempDir.FullName);
    TestExportXlsx(helperBin, tempDir.FullName);
    Console.WriteLine("All Native AOT OpenXML smoke tests passed.");
    return 0;
}
finally
{
    tempDir.Delete(recursive: true);
}

static void RunHelper(string helperBin, string input, string spec, string output)
{
    var psi = new ProcessStartInfo(helperBin)
    {
        RedirectStandardOutput = true,
        RedirectStandardError = true,
        UseShellExecute = false,
    };
    psi.ArgumentList.Add("fill");
    psi.ArgumentList.Add("--input");
    psi.ArgumentList.Add(input);
    psi.ArgumentList.Add("--spec");
    psi.ArgumentList.Add(spec);
    psi.ArgumentList.Add("--output");
    psi.ArgumentList.Add(output);

    using var proc = Process.Start(psi)
        ?? throw new InvalidOperationException("failed to start helper binary");
    var stdout = proc.StandardOutput.ReadToEnd();
    var stderr = proc.StandardError.ReadToEnd();
    proc.WaitForExit();
    if (proc.ExitCode != 0)
    {
        throw new InvalidOperationException(
            $"helper exited with {proc.ExitCode}: stdout={stdout} stderr={stderr}");
    }
}

static (int ExitCode, JsonDocument Json) RunValidate(string helperBin, string input)
{
    return RunJsonCommand(helperBin, ["validate", "--input", input]);
}

static (int ExitCode, JsonDocument Json) RunJsonCommand(string helperBin, string[] arguments)
{
    var psi = new ProcessStartInfo(helperBin)
    {
        RedirectStandardOutput = true,
        RedirectStandardError = true,
        UseShellExecute = false,
    };
    foreach (var arg in arguments)
    {
        psi.ArgumentList.Add(arg);
    }

    using var proc = Process.Start(psi)
        ?? throw new InvalidOperationException("failed to start helper binary");
    var stdout = proc.StandardOutput.ReadToEnd();
    var stderr = proc.StandardError.ReadToEnd();
    proc.WaitForExit();
    if (string.IsNullOrWhiteSpace(stdout))
    {
        throw new InvalidOperationException($"{arguments[0]} produced empty stdout (exit={proc.ExitCode}, stderr={stderr})");
    }
    return (proc.ExitCode, JsonDocument.Parse(stdout));
}

static void AssertValidOoxml(OpenXmlPackage package, string label)
{
    var validator = new OpenXmlValidator();
    var errors = validator.Validate(package).ToList();
    if (errors.Count > 0)
    {
        var details = string.Join("; ", errors.Select(e => $"{e.Path?.XPath}: {e.Description}"));
        throw new InvalidOperationException($"{label} OpenXmlValidator errors: {details}");
    }
}

static void Assert(bool condition, string message)
{
    if (!condition)
    {
        throw new InvalidOperationException($"Assertion failed: {message}");
    }
}

static void TestDocx(string helperBin, string dir)
{
    var input = Path.Combine(dir, "in.docx");
    var spec = Path.Combine(dir, "docx-spec.json");
    var output = Path.Combine(dir, "out.docx");

    using (var doc = WordprocessingDocument.Create(input, WordprocessingDocumentType.Document))
    {
        var main = doc.AddMainDocumentPart();
        var headerPart = main.AddNewPart<HeaderPart>();
        headerPart.Header = new Word.Header(
            new Word.Paragraph(new Word.Run(new Word.Text("Header: {{company}}"))));
        var headerId = main.GetIdOfPart(headerPart);

        var body = new Word.Body();
        // Split-run placeholder with Bold on the first run
        body.Append(new Word.Paragraph(
            new Word.Run(new Word.RunProperties(new Word.Bold()), new Word.Text("{{")),
            new Word.Run(new Word.Text("company")),
            new Word.Run(new Word.Text("}} 合同"))
        ));
        body.Append(new Word.Paragraph(new Word.Run(new Word.Text("Seal: {{seal}}"))));

        var table = new Word.Table(
            new Word.TableProperties(),
            new Word.TableGrid(
                new Word.GridColumn { Width = "2400" },
                new Word.GridColumn { Width = "2400" }
            ),
            new Word.TableRow(
                new Word.TableCell(new Word.Paragraph(new Word.Run(new Word.Text("项目")))),
                new Word.TableCell(new Word.Paragraph(new Word.Run(new Word.Text("金额"))))
            ),
            new Word.TableRow(
                new Word.TableCell(new Word.Paragraph(new Word.Run(new Word.Text("{{items}}{{name}}")))),
                new Word.TableCell(new Word.Paragraph(new Word.Run(new Word.Text("{{price}}"))))
            ),
            new Word.TableRow(
                new Word.TableCell(new Word.Paragraph(new Word.Run(new Word.Text("备注：")))),
                new Word.TableCell(new Word.Paragraph(new Word.Run(new Word.Text(""))))
            )
        );
        body.Append(table);
        body.Append(new Word.SectionProperties(
            new Word.HeaderReference { Type = Word.HeaderFooterValues.Default, Id = headerId }));

        main.Document = new Word.Document(body);
        main.Document.Save();
    }

    var specObj = new
    {
        textReplacements = new Dictionary<string, string> { ["{{company}}"] = "SupaCloud 科技" },
        tables = new[]
        {
            new
            {
                anchor = "{{items}}",
                rows = new[]
                {
                    new Dictionary<string, string> { ["{{name}}"] = "存储服务", ["{{price}}"] = "100" },
                    new Dictionary<string, string> { ["{{name}}"] = "计算服务", ["{{price}}"] = "200" },
                },
            },
        },
        docxCells = new[]
        {
            new { tableIndex = 0, rowIndex = 3, cellIndex = 0, value = "line1\nline2", mode = "append" },
            new { tableIndex = 0, rowIndex = 3, cellIndex = 1, value = "审批签字", mode = "replace" },
        },
        images = new object[]
        {
            new
            {
                target = "docx-anchor",
                anchor = "{{seal}}",
                dataBase64 = TinyPngBase64,
                mimeType = "image/png",
                widthPx = 64,
                heightPx = 32,
                altText = "印章",
            },
            new
            {
                target = "docx-cell",
                tableIndex = 0,
                rowIndex = 3,
                cellIndex = 1,
                dataBase64 = TinyPngBase64,
                mimeType = "image/png",
                widthPx = 48,
                heightPx = 24,
                altText = "签名",
            },
        },
    };
    File.WriteAllText(spec, JsonSerializer.Serialize(specObj));

    RunHelper(helperBin, input, spec, output);

    using (var outDoc = WordprocessingDocument.Open(output, false))
    {
        AssertValidOoxml(outDoc, "docx");

        var mainOut = outDoc.MainDocumentPart!;
        var bodyOut = mainOut.Document!.Body!;
        var bodyText = bodyOut.InnerText;
        Assert(bodyText.Contains("SupaCloud 科技 合同", StringComparison.Ordinal), "docx split-run replacement");
        var firstRun = bodyOut.Elements<Word.Paragraph>().First().Elements<Word.Run>().First();
        Assert(firstRun.RunProperties?.Bold is not null, "docx preserved Bold formatting");

        var rows = bodyOut.Elements<Word.Table>().First().Elements<Word.TableRow>().ToList();
        Assert(rows.Count == 4, $"expected 4 docx rows, got {rows.Count}");
        Assert(rows[1].InnerText == "存储服务100", $"unexpected row 1: {rows[1].InnerText}");
        Assert(rows[2].InnerText == "计算服务200", $"unexpected row 2: {rows[2].InnerText}");
        Assert(rows[3].Elements<Word.TableCell>().ElementAt(0).InnerText == "备注：line1line2", "docxCells append + multiline");
        Assert(rows[3].Elements<Word.TableCell>().ElementAt(0).Descendants<Word.Break>().Any(), "docxCells multiline break");
        Assert(rows[3].Elements<Word.TableCell>().ElementAt(1).InnerText == "审批签字", "docxCells replace");
        Assert(mainOut.ImageParts.Count() == 2, $"expected 2 docx ImageParts, got {mainOut.ImageParts.Count()}");
        Assert(bodyOut.Descendants<Word.Drawing>().Count() == 2, "expected 2 Word.Drawing nodes");

        var headerText = mainOut.HeaderParts.First().Header!.InnerText;
        Assert(headerText == "Header: SupaCloud 科技", $"unexpected header: {headerText}");
    }

    var (validateExit, validateJson) = RunValidate(helperBin, output);
    Assert(validateExit == 0, "docx validate exited non-zero");
    Assert(validateJson.RootElement.GetProperty("valid").GetBoolean(), "docx validate valid=true");
}

static void TestXlsx(string helperBin, string dir)
{
    var input = Path.Combine(dir, "in.xlsx");
    var spec = Path.Combine(dir, "xlsx-spec.json");
    var output = Path.Combine(dir, "out.xlsx");

    using (var doc = SpreadsheetDocument.Create(input, SpreadsheetDocumentType.Workbook))
    {
        var wbPart = doc.AddWorkbookPart();
        wbPart.Workbook = new Spreadsheet.Workbook();

        var stylesPart = wbPart.AddNewPart<WorkbookStylesPart>();
        stylesPart.Stylesheet = new Spreadsheet.Stylesheet(
            new Spreadsheet.Fonts(new Spreadsheet.Font(), new Spreadsheet.Font(new Spreadsheet.Bold())),
            new Spreadsheet.Fills(new Spreadsheet.Fill(new Spreadsheet.PatternFill { PatternType = Spreadsheet.PatternValues.None })),
            new Spreadsheet.Borders(new Spreadsheet.Border()),
            new Spreadsheet.CellFormats(
                new Spreadsheet.CellFormat(),
                new Spreadsheet.CellFormat { FontId = 1U, ApplyFont = true })
        );

        var sstPart = wbPart.AddNewPart<SharedStringTablePart>();
        sstPart.SharedStringTable = new Spreadsheet.SharedStringTable(
            new Spreadsheet.SharedStringItem(new Spreadsheet.Text("Title: {{company}}")),
            new Spreadsheet.SharedStringItem(new Spreadsheet.Text("{{rows}}{{item}}")),
            new Spreadsheet.SharedStringItem(new Spreadsheet.Text("{{qty}}"))
        );

        var wsPart = wbPart.AddNewPart<WorksheetPart>();
        wsPart.Worksheet = new Spreadsheet.Worksheet(
            new Spreadsheet.SheetData(
                new Spreadsheet.Row(
                    new Spreadsheet.Cell
                    {
                        CellReference = "A1",
                        DataType = Spreadsheet.CellValues.SharedString,
                        CellValue = new Spreadsheet.CellValue("0"),
                        StyleIndex = 1U,
                    },
                    new Spreadsheet.Cell
                    {
                        CellReference = "B1",
                        StyleIndex = 1U,
                    }
                ) { RowIndex = 1U },
                new Spreadsheet.Row(
                    new Spreadsheet.Cell
                    {
                        CellReference = "A2",
                        DataType = Spreadsheet.CellValues.SharedString,
                        CellValue = new Spreadsheet.CellValue("1"),
                        StyleIndex = 1U,
                    },
                    new Spreadsheet.Cell
                    {
                        CellReference = "B2",
                        DataType = Spreadsheet.CellValues.SharedString,
                        CellValue = new Spreadsheet.CellValue("2"),
                    },
                    new Spreadsheet.Cell
                    {
                        CellReference = "C2",
                    },
                    new Spreadsheet.Cell
                    {
                        CellReference = "D2",
                        CellFormula = new Spreadsheet.CellFormula("B2*2"),
                    }
                ) { RowIndex = 2U },
                new Spreadsheet.Row(
                    new Spreadsheet.Cell
                    {
                        CellReference = "A3",
                        DataType = Spreadsheet.CellValues.InlineString,
                        InlineString = new Spreadsheet.InlineString(new Spreadsheet.Text("Footer")),
                    },
                    new Spreadsheet.Cell
                    {
                        CellReference = "C3",
                        CellFormula = new Spreadsheet.CellFormula("SUM(B2:B3)"),
                    }
                ) { RowIndex = 3U }
            ),
            new Spreadsheet.MergeCells(
                new Spreadsheet.MergeCell { Reference = "B2:C2" },
                new Spreadsheet.MergeCell { Reference = "A3:B3" }
            ) { Count = 2U }
        );

        var sheets = wbPart.Workbook.AppendChild(new Spreadsheet.Sheets());
        sheets.Append(new Spreadsheet.Sheet
        {
            Id = wbPart.GetIdOfPart(wsPart),
            SheetId = 1U,
            Name = "Report",
        });
        wbPart.Workbook.AppendChild(new Spreadsheet.DefinedNames(
            new Spreadsheet.DefinedName("Report!$A$1:$D$3") { Name = "_xlnm.Print_Area", LocalSheetId = 0U }
        ));
        wbPart.Workbook.Save();
    }

    var specObj = new
    {
        textReplacements = new Dictionary<string, string> { ["{{company}}"] = "SupaCloud" },
        tables = new[]
        {
            new
            {
                anchor = "{{rows}}",
                rows = new[]
                {
                    new Dictionary<string, string> { ["{{item}}"] = "Alpha", ["{{qty}}"] = "10" },
                    new Dictionary<string, string> { ["{{item}}"] = "Beta", ["{{qty}}"] = "20" },
                },
            },
        },
        cells = new[]
        {
            new { sheet = "Report", cell = "B1", value = "42.5", type = "number" },
            new { sheet = "Report", cell = "C1", value = "true", type = "boolean" },
        },
        images = new[]
        {
            new
            {
                target = "xlsx-cell",
                sheet = "Report",
                cell = "E1",
                dataBase64 = TinyPngBase64,
                mimeType = "image/png",
                widthPx = 96,
                heightPx = 24,
                altText = "签名",
            },
        },
    };
    File.WriteAllText(spec, JsonSerializer.Serialize(specObj));

    RunHelper(helperBin, input, spec, output);

    using (var outDoc = SpreadsheetDocument.Open(output, false))
    {
        AssertValidOoxml(outDoc, "xlsx");

        var wbOut = outDoc.WorkbookPart!;
        var wsOut = wbOut.WorksheetParts.First();
        var sstOut = wbOut.SharedStringTablePart!.SharedStringTable!;
        var rows = wsOut.Worksheet!.GetFirstChild<Spreadsheet.SheetData>()!.Elements<Spreadsheet.Row>().ToList();
        Assert(rows.Count == 4, $"expected 4 xlsx rows, got {rows.Count}");

        var b1 = rows[0].Elements<Spreadsheet.Cell>().First(c => c.CellReference == "B1");
        Assert(b1.StyleIndex?.Value == 1U, "xlsx B1 preserved StyleIndex");
        Assert(b1.CellValue?.Text == "42.5", "xlsx B1 numeric value");

        var c1 = rows[0].Elements<Spreadsheet.Cell>().First(c => c.CellReference == "C1");
        Assert(c1.DataType?.Value == Spreadsheet.CellValues.Boolean && c1.CellValue?.Text == "1", "xlsx C1 boolean value");

        var a2 = rows[1].Elements<Spreadsheet.Cell>().First(c => c.CellReference == "A2");
        var a2Idx = int.Parse(a2.CellValue!.Text);
        Assert(sstOut.Elements<Spreadsheet.SharedStringItem>().ElementAt(a2Idx).InnerText == "Alpha", "xlsx expanded row 2");
        Assert(rows[3].RowIndex?.Value == 4U, "xlsx shifted footer row to index 4");

        var d3 = rows[2].Elements<Spreadsheet.Cell>().First(c => c.CellReference == "D3");
        Assert(d3.CellFormula?.Text == "B3*2", $"expected cloned formula B3*2, got {d3.CellFormula?.Text}");

        var merges = wsOut.Worksheet.GetFirstChild<Spreadsheet.MergeCells>()!.Elements<Spreadsheet.MergeCell>()
            .Select(m => m.Reference?.Value).ToList();
        Assert(merges.Contains("B2:C2") && merges.Contains("B3:C3") && merges.Contains("A4:B4"),
            $"unexpected merges: {string.Join(",", merges)}");

        var printArea = wbOut.Workbook!.DefinedNames!.Elements<Spreadsheet.DefinedName>().First().Text;
        Assert(printArea == "Report!$A$1:$D$4", $"unexpected Print_Area: {printArea}");

        Assert(wsOut.DrawingsPart is not null && wsOut.DrawingsPart.ImageParts.Count() == 1, "xlsx embedded image");
    }

    var (validateExit, validateJson) = RunValidate(helperBin, output);
    Assert(validateExit == 0, "xlsx validate exited non-zero");
    Assert(validateJson.RootElement.GetProperty("valid").GetBoolean(), "xlsx validate valid=true");
}

static void TestPptx(string helperBin, string dir)
{
    var input = Path.Combine(dir, "in.pptx");
    var spec = Path.Combine(dir, "pptx-spec.json");
    var output = Path.Combine(dir, "out.pptx");

    using (var doc = PresentationDocument.Create(input, PresentationDocumentType.Presentation))
    {
        var presPart = doc.AddPresentationPart();
        presPart.Presentation = new Presentation.Presentation();

        var slideMasterPart = presPart.AddNewPart<SlideMasterPart>();
        var slideLayoutPart = slideMasterPart.AddNewPart<SlideLayoutPart>();
        var themePart = slideMasterPart.AddNewPart<ThemePart>();
        var slidePart = presPart.AddNewPart<SlidePart>();

        themePart.Theme = new Drawing.Theme(
            new Drawing.ThemeElements(
                new Drawing.ColorScheme(
                    new Drawing.Dark1Color(new Drawing.RgbColorModelHex { Val = "000000" }),
                    new Drawing.Light1Color(new Drawing.RgbColorModelHex { Val = "FFFFFF" }),
                    new Drawing.Dark2Color(new Drawing.RgbColorModelHex { Val = "1F497D" }),
                    new Drawing.Light2Color(new Drawing.RgbColorModelHex { Val = "EEECE1" }),
                    new Drawing.Accent1Color(new Drawing.RgbColorModelHex { Val = "4F81BD" }),
                    new Drawing.Accent2Color(new Drawing.RgbColorModelHex { Val = "C0504D" }),
                    new Drawing.Accent3Color(new Drawing.RgbColorModelHex { Val = "9BBB59" }),
                    new Drawing.Accent4Color(new Drawing.RgbColorModelHex { Val = "8064A2" }),
                    new Drawing.Accent5Color(new Drawing.RgbColorModelHex { Val = "4BACC6" }),
                    new Drawing.Accent6Color(new Drawing.RgbColorModelHex { Val = "F79646" }),
                    new Drawing.Hyperlink(new Drawing.RgbColorModelHex { Val = "0000FF" }),
                    new Drawing.FollowedHyperlinkColor(new Drawing.RgbColorModelHex { Val = "800080" }))
                { Name = "Office" },
                new Drawing.FontScheme(
                    new Drawing.MajorFont(
                        new Drawing.LatinFont { Typeface = "Calibri" },
                        new Drawing.EastAsianFont { Typeface = "" },
                        new Drawing.ComplexScriptFont { Typeface = "" }),
                    new Drawing.MinorFont(
                        new Drawing.LatinFont { Typeface = "Calibri" },
                        new Drawing.EastAsianFont { Typeface = "" },
                        new Drawing.ComplexScriptFont { Typeface = "" }))
                { Name = "Office" },
                new Drawing.FormatScheme(
                    new Drawing.FillStyleList(
                        new Drawing.SolidFill(new Drawing.SchemeColor { Val = Drawing.SchemeColorValues.PhColor }),
                        new Drawing.SolidFill(new Drawing.SchemeColor { Val = Drawing.SchemeColorValues.PhColor }),
                        new Drawing.SolidFill(new Drawing.SchemeColor { Val = Drawing.SchemeColorValues.PhColor })),
                    new Drawing.LineStyleList(
                        new Drawing.Outline(new Drawing.SolidFill(new Drawing.SchemeColor { Val = Drawing.SchemeColorValues.PhColor })) { Width = 9525 },
                        new Drawing.Outline(new Drawing.SolidFill(new Drawing.SchemeColor { Val = Drawing.SchemeColorValues.PhColor })) { Width = 25400 },
                        new Drawing.Outline(new Drawing.SolidFill(new Drawing.SchemeColor { Val = Drawing.SchemeColorValues.PhColor })) { Width = 38100 }),
                    new Drawing.EffectStyleList(
                        new Drawing.EffectStyle(new Drawing.EffectList()),
                        new Drawing.EffectStyle(new Drawing.EffectList()),
                        new Drawing.EffectStyle(new Drawing.EffectList())),
                    new Drawing.BackgroundFillStyleList(
                        new Drawing.SolidFill(new Drawing.SchemeColor { Val = Drawing.SchemeColorValues.PhColor }),
                        new Drawing.SolidFill(new Drawing.SchemeColor { Val = Drawing.SchemeColorValues.PhColor }),
                        new Drawing.SolidFill(new Drawing.SchemeColor { Val = Drawing.SchemeColorValues.PhColor })))
                { Name = "Office" }))
        { Name = "Office Theme" };
        themePart.Theme.Save();

        slideLayoutPart.SlideLayout = new Presentation.SlideLayout(
            new Presentation.CommonSlideData(
                new Presentation.ShapeTree(
                    new Presentation.NonVisualGroupShapeProperties(
                        new Presentation.NonVisualDrawingProperties { Id = 1U, Name = "" },
                        new Presentation.NonVisualGroupShapeDrawingProperties(),
                        new Presentation.ApplicationNonVisualDrawingProperties()),
                    new Presentation.GroupShapeProperties())))
        {
            Type = Presentation.SlideLayoutValues.Blank,
        };
        slideLayoutPart.AddPart(slideMasterPart);
        slideLayoutPart.SlideLayout.Save();

        slideMasterPart.SlideMaster = new Presentation.SlideMaster(
            new Presentation.CommonSlideData(
                new Presentation.ShapeTree(
                    new Presentation.NonVisualGroupShapeProperties(
                        new Presentation.NonVisualDrawingProperties { Id = 1U, Name = "" },
                        new Presentation.NonVisualGroupShapeDrawingProperties(),
                        new Presentation.ApplicationNonVisualDrawingProperties()),
                    new Presentation.GroupShapeProperties())),
            new Presentation.ColorMap
            {
                Background1 = Drawing.ColorSchemeIndexValues.Light1,
                Text1 = Drawing.ColorSchemeIndexValues.Dark1,
                Background2 = Drawing.ColorSchemeIndexValues.Light2,
                Text2 = Drawing.ColorSchemeIndexValues.Dark2,
                Accent1 = Drawing.ColorSchemeIndexValues.Accent1,
                Accent2 = Drawing.ColorSchemeIndexValues.Accent2,
                Accent3 = Drawing.ColorSchemeIndexValues.Accent3,
                Accent4 = Drawing.ColorSchemeIndexValues.Accent4,
                Accent5 = Drawing.ColorSchemeIndexValues.Accent5,
                Accent6 = Drawing.ColorSchemeIndexValues.Accent6,
                Hyperlink = Drawing.ColorSchemeIndexValues.Hyperlink,
                FollowedHyperlink = Drawing.ColorSchemeIndexValues.FollowedHyperlink,
            },
            new Presentation.SlideLayoutIdList(
                new Presentation.SlideLayoutId
                {
                    Id = 2147483649U,
                    RelationshipId = slideMasterPart.GetIdOfPart(slideLayoutPart),
                }));
        slideMasterPart.SlideMaster.Save();

        var shape = new Presentation.Shape(
            new Presentation.NonVisualShapeProperties(
                new Presentation.NonVisualDrawingProperties { Id = 2U, Name = "Title" },
                new Presentation.NonVisualShapeDrawingProperties(),
                new Presentation.ApplicationNonVisualDrawingProperties()),
            new Presentation.ShapeProperties(),
            new Presentation.TextBody(
                new Drawing.BodyProperties(),
                new Drawing.ListStyle(),
                new Drawing.Paragraph(
                    new Drawing.Run(new Drawing.Text("{{")),
                    new Drawing.Run(new Drawing.Text("company")),
                    new Drawing.Run(new Drawing.Text("}} Deck"))
                )));

        var tbl = new Drawing.Table(
            new Drawing.TableProperties(),
            new Drawing.TableGrid(new Drawing.GridColumn { Width = 1000000L }),
            new Drawing.TableRow(
                new Drawing.TableCell(
                    new Drawing.TextBody(
                        new Drawing.BodyProperties(),
                        new Drawing.ListStyle(),
                        new Drawing.Paragraph(new Drawing.Run(new Drawing.Text("{{slides}}{{metric}}")))),
                    new Drawing.TableCellProperties())
            ) { Height = 370840L });

        var graphicFrame = new Presentation.GraphicFrame(
            new Presentation.NonVisualGraphicFrameProperties(
                new Presentation.NonVisualDrawingProperties { Id = 3U, Name = "Table" },
                new Presentation.NonVisualGraphicFrameDrawingProperties(),
                new Presentation.ApplicationNonVisualDrawingProperties()),
            new Presentation.Transform(
                new Drawing.Offset { X = 0L, Y = 0L },
                new Drawing.Extents { Cx = 1000000L, Cy = 500000L }),
            new Drawing.Graphic(
                new Drawing.GraphicData(tbl)
                {
                    Uri = "http://schemas.openxmlformats.org/drawingml/2006/table",
                }));

        slidePart.Slide = new Presentation.Slide(
            new Presentation.CommonSlideData(
                new Presentation.ShapeTree(
                    new Presentation.NonVisualGroupShapeProperties(
                        new Presentation.NonVisualDrawingProperties { Id = 1U, Name = "" },
                        new Presentation.NonVisualGroupShapeDrawingProperties(),
                        new Presentation.ApplicationNonVisualDrawingProperties()),
                    new Presentation.GroupShapeProperties(),
                    shape,
                    graphicFrame)));
        slidePart.AddPart(slideLayoutPart);
        slidePart.Slide.Save();

        presPart.Presentation.AppendChild(new Presentation.SlideMasterIdList(
            new Presentation.SlideMasterId
            {
                Id = 2147483648U,
                RelationshipId = presPart.GetIdOfPart(slideMasterPart),
            }));
        var slideIdList = presPart.Presentation.AppendChild(new Presentation.SlideIdList());
        slideIdList.Append(new Presentation.SlideId
        {
            Id = 256U,
            RelationshipId = presPart.GetIdOfPart(slidePart),
        });
        presPart.Presentation.AppendChild(new Presentation.SlideSize
        {
            Cx = 9144000,
            Cy = 6858000,
            Type = Presentation.SlideSizeValues.Screen4x3,
        });
        presPart.Presentation.AppendChild(new Presentation.NotesSize { Cx = 6858000L, Cy = 9144000L });
        presPart.Presentation.Save();
    }

    var specObj = new
    {
        textReplacements = new Dictionary<string, string> { ["{{company}}"] = "SupaCloud" },
        tables = new[]
        {
            new
            {
                anchor = "{{slides}}",
                rows = new[]
                {
                    new Dictionary<string, string> { ["{{metric}}"] = "99.9% SLA" },
                    new Dictionary<string, string> { ["{{metric}}"] = "Zero Runtime" },
                },
            },
        },
    };
    File.WriteAllText(spec, JsonSerializer.Serialize(specObj));

    RunHelper(helperBin, input, spec, output);

    using (var outDoc = PresentationDocument.Open(output, false))
    {
        AssertValidOoxml(outDoc, "pptx");

        var slideOut = outDoc.PresentationPart!.SlideParts.First().Slide!;
        Assert(slideOut.InnerText.Contains("SupaCloud Deck", StringComparison.Ordinal), "pptx split-run replacement");
        var tblRows = slideOut.Descendants<Drawing.Table>().First().Elements<Drawing.TableRow>().ToList();
        Assert(tblRows.Count == 2, $"expected 2 pptx table rows, got {tblRows.Count}");
        Assert(tblRows[0].InnerText == "99.9% SLA", $"unexpected pptx row 0: {tblRows[0].InnerText}");
        Assert(tblRows[1].InnerText == "Zero Runtime", $"unexpected pptx row 1: {tblRows[1].InnerText}");
    }

    var (validateExit, validateJson) = RunValidate(helperBin, output);
    Assert(validateExit == 0, "pptx validate exited non-zero");
    Assert(validateJson.RootElement.GetProperty("valid").GetBoolean(), "pptx validate valid=true");
}

static void TestValidateInvalid(string helperBin, string dir)
{
    var broken = Path.Combine(dir, "broken.docx");
    File.WriteAllBytes(broken, [0x50, 0x4B, 0x03, 0x04, 0x00, 0x01]);
    var (validateExit, validateJson) = RunValidate(helperBin, broken);
    Assert(validateExit == 1, $"expected validate exit 1 for corrupt docx, got {validateExit}");
    Assert(!validateJson.RootElement.GetProperty("valid").GetBoolean(), "corrupt docx must report valid=false");
}

static void TestSanitizeDocxAndXlsx(string helperBin, string dir)
{
    var dirtyDocx = Path.Combine(dir, "dirty.docx");
    var cleanDocx = Path.Combine(dir, "clean.docx");
    using (var doc = WordprocessingDocument.Create(dirtyDocx, WordprocessingDocumentType.Document))
    {
        doc.PackageProperties.Creator = "Internal Reviewer";
        doc.PackageProperties.Title = "Secret Draft";
        var main = doc.AddMainDocumentPart();
        var commentsPart = main.AddNewPart<WordprocessingCommentsPart>();
        commentsPart.Comments = new Word.Comments(
            new Word.Comment(new Word.Paragraph(new Word.Run(new Word.Text("Fix clause 2"))))
            {
                Id = "1",
                Author = "Reviewer",
            });
        var settingsPart = main.AddNewPart<DocumentSettingsPart>();
        settingsPart.Settings = new Word.Settings(new Word.TrackRevisions());

        main.Document = new Word.Document(
            new Word.Body(
                new Word.Paragraph(
                    new Word.CommentRangeStart { Id = "1" },
                    new Word.Run(new Word.Text("Base ")),
                    new Word.InsertedRun(new Word.Run(new Word.Text("Accepted"))),
                    new Word.DeletedRun(new Word.Run(new Word.DeletedText("Removed"))),
                    new Word.CommentRangeEnd { Id = "1" },
                    new Word.Run(new Word.CommentReference { Id = "1" })
                )));
        main.Document.Save();
    }

    var (sanDocxCode, sanDocxJson) = RunJsonCommand(helperBin, ["sanitize", "--input", dirtyDocx, "--output", cleanDocx]);
    Assert(sanDocxCode == 0, "sanitize docx exited non-zero");
    Assert(sanDocxJson.RootElement.GetProperty("commentsRemoved").GetInt32() >= 1, "docx commentsRemoved >= 1");
    Assert(sanDocxJson.RootElement.GetProperty("revisionsAccepted").GetInt32() >= 2, "docx revisionsAccepted >= 2");
    Assert(sanDocxJson.RootElement.GetProperty("metadataScrubbed").GetBoolean(), "docx metadataScrubbed");

    using (var verified = WordprocessingDocument.Open(cleanDocx, false))
    {
        AssertValidOoxml(verified, "sanitized-docx");
        Assert(verified.MainDocumentPart!.WordprocessingCommentsPart is null, "docx comments part deleted");
        Assert(string.IsNullOrEmpty(verified.PackageProperties.Creator), "docx creator cleared");
        var text = verified.MainDocumentPart.Document!.Body!.InnerText;
        Assert(text == "Base Accepted", $"expected 'Base Accepted', got '{text}'");
    }

    var dirtyXlsx = Path.Combine(dir, "dirty.xlsx");
    var cleanXlsx = Path.Combine(dir, "clean.xlsx");
    using (var doc = SpreadsheetDocument.Create(dirtyXlsx, SpreadsheetDocumentType.Workbook))
    {
        doc.PackageProperties.Creator = "Finance Analyst";
        var wbPart = doc.AddWorkbookPart();
        wbPart.Workbook = new Spreadsheet.Workbook();
        var visibleWs = wbPart.AddNewPart<WorksheetPart>();
        visibleWs.Worksheet = new Spreadsheet.Worksheet(
            new Spreadsheet.SheetData(
                new Spreadsheet.Row(
                    new Spreadsheet.Cell
                    {
                        CellReference = "A1",
                        DataType = Spreadsheet.CellValues.InlineString,
                        InlineString = new Spreadsheet.InlineString(new Spreadsheet.Text("Public")),
                    })
                { RowIndex = 1U }));
        var hiddenWs = wbPart.AddNewPart<WorksheetPart>();
        hiddenWs.Worksheet = new Spreadsheet.Worksheet(
            new Spreadsheet.SheetData(
                new Spreadsheet.Row(
                    new Spreadsheet.Cell
                    {
                        CellReference = "A1",
                        DataType = Spreadsheet.CellValues.InlineString,
                        InlineString = new Spreadsheet.InlineString(new Spreadsheet.Text("Secret")),
                    })
                { RowIndex = 1U }));
        var sheets = wbPart.Workbook.AppendChild(new Spreadsheet.Sheets());
        sheets.Append(
            new Spreadsheet.Sheet { Id = wbPart.GetIdOfPart(visibleWs), SheetId = 1U, Name = "Summary" },
            new Spreadsheet.Sheet { Id = wbPart.GetIdOfPart(hiddenWs), SheetId = 2U, Name = "HiddenCost", State = Spreadsheet.SheetStateValues.Hidden });
        wbPart.Workbook.Save();
    }

    var (sanXlsxCode, sanXlsxJson) = RunJsonCommand(helperBin, ["sanitize", "--input", dirtyXlsx, "--output", cleanXlsx]);
    Assert(sanXlsxCode == 0, "sanitize xlsx exited non-zero");
    Assert(sanXlsxJson.RootElement.GetProperty("hiddenSheetsRemoved").GetArrayLength() == 1, "xlsx hidden sheet removed");
    using (var verified = SpreadsheetDocument.Open(cleanXlsx, false))
    {
        AssertValidOoxml(verified, "sanitized-xlsx");
        Assert(verified.WorkbookPart!.WorksheetParts.Count() == 1, "xlsx only visible sheet remains");
    }
}

static void TestExtractDocxXlsxPptx(string helperBin, string dir)
{
    var (docxCode, docxJson) = RunJsonCommand(helperBin, ["extract", "--input", Path.Combine(dir, "out.docx")]);
    Assert(docxCode == 0, "extract docx exited non-zero");
    Assert(docxJson.RootElement.GetProperty("text").GetString()!.Contains("SupaCloud 科技", StringComparison.Ordinal), "extract docx text");
    Assert(docxJson.RootElement.GetProperty("tables").GetArrayLength() == 1, "extract docx tables");

    var (xlsxCode, xlsxJson) = RunJsonCommand(helperBin, ["extract", "--input", Path.Combine(dir, "out.xlsx")]);
    Assert(xlsxCode == 0, "extract xlsx exited non-zero");
    Assert(xlsxJson.RootElement.GetProperty("sheets").GetArrayLength() == 1, "extract xlsx sheets");

    var (pptxCode, pptxJson) = RunJsonCommand(helperBin, ["extract", "--input", Path.Combine(dir, "out.pptx")]);
    Assert(pptxCode == 0, "extract pptx exited non-zero");
    Assert(pptxJson.RootElement.GetProperty("slides").GetArrayLength() == 1, "extract pptx slides");
}

static void TestExportXlsx(string helperBin, string dir)
{
    var specPath = Path.Combine(dir, "export-spec.json");
    var outputPath = Path.Combine(dir, "exported.xlsx");
    var specObj = new
    {
        sheets = new[]
        {
            new
            {
                name = "Ledger",
                freezeHeader = true,
                columns = new[]
                {
                    new { header = "Account", width = 24.0 },
                    new { header = "Amount", width = 16.0 },
                    new { header = "Approved", width = 12.0 },
                },
                rows = new[]
                {
                    new object[]
                    {
                        new { value = "主营业务收入", type = "string" },
                        new { value = "12345.67", type = "number" },
                        new { value = "true", type = "boolean" },
                    },
                },
            },
        },
    };
    File.WriteAllText(specPath, JsonSerializer.Serialize(specObj));

    var (expCode, expJson) = RunJsonCommand(helperBin, ["export-xlsx", "--spec", specPath, "--output", outputPath]);
    Assert(expCode == 0, "export-xlsx exited non-zero");
    Assert(expJson.RootElement.GetProperty("sheetCount").GetInt32() == 1, "export-xlsx sheetCount=1");
    Assert(expJson.RootElement.GetProperty("rowCount").GetInt32() == 2, "export-xlsx rowCount=2");

    using var outDoc = SpreadsheetDocument.Open(outputPath, false);
    AssertValidOoxml(outDoc, "exported-xlsx");
    var (vCode, vJson) = RunValidate(helperBin, outputPath);
    Assert(vCode == 0 && vJson.RootElement.GetProperty("valid").GetBoolean(), "export-xlsx validates cleanly");
}
