# Builds statement-sheet.xlsx beside this file: the August statement as a bank
# exports it to Excel. Standard library only, so it runs anywhere:
#
#   python3 make-xlsx-fixture.py
#
# It is written by hand rather than with a spreadsheet library so it carries
# exactly the things the reader has to get right:
#
#   - dates stored as day counts with a date style (as Excel keeps them),
#   - text in the shared-strings table, and one cell as an inline string,
#   - amounts as plain numbers, one of them a float that is not exact,
#   - an empty column between Description and Debit,
#   - a second, hidden sheet whose contents must not come through,
#   - deflate compression, as Excel writes it.

import os
import zipfile
from datetime import date

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "statement-sheet.xlsx")

ROWS = [
    (date(2026, 8, 1), "OPENING BALANCE", None, 12430),
    (date(2026, 8, 3), "TAP*DUB4471 AE", 28, 12402),
    (date(2026, 8, 4), "CARREFOUR MALL OF EMIRATES", 412.75, 11989.25),
    (date(2026, 8, 7), "TLB*ORDER 88213", 96.50000000000001, 11892.75),
    (date(2026, 8, 14), "SALARY CREDIT ACME FZE", None, 31892.75),
    (date(2026, 8, 15), "IKEA JEBEL ALI & CO", 1450, 30442.75),
]

strings = []


def s(text):
    if text not in strings:
        strings.append(text)
    return strings.index(text)


def esc(t):
    return t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def serial(d):
    return (d - date(1899, 12, 30)).days


cells = []
head = ["Date", "Description", "", "Debit", "Balance"]
cells.append(
    '<row r="1">'
    + "".join(
        f'<c r="{col}1" t="s"><v>{s(h)}</v></c>' for col, h in zip("ABCDE", head) if h
    )
    + "</row>"
)
for i, (d, desc, debit, bal) in enumerate(ROWS, start=2):
    row = f'<row r="{i}"><c r="A{i}" s="1"><v>{serial(d)}</v></c>'
    if i == 3:
        row += f'<c r="B{i}" t="inlineStr"><is><t>{esc(desc)}</t></is></c>'
    else:
        row += f'<c r="B{i}" t="s"><v>{s(desc)}</v></c>'
    if debit is not None:
        row += f'<c r="D{i}" s="2"><v>{repr(float(debit))}</v></c>'
    row += f'<c r="E{i}" s="2"><v>{repr(float(bal))}</v></c></row>'
    cells.append(row)

NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
RNS = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'

sheet1 = f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet {NS}><sheetData>{"".join(cells)}</sheetData></worksheet>'
sheet2 = f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet {NS}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>HIDDEN WORKINGS</t></is></c></row></sheetData></worksheet>'
shared = (
    f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst {NS} count="{len(strings)}" uniqueCount="{len(strings)}">'
    + "".join(f"<si><t>{esc(t)}</t></si>" for t in strings)
    + "</sst>"
)
styles = (
    f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet {NS}>'
    '<numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts>'
    '<cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="164" applyNumberFormat="1"/><xf numFmtId="4" applyNumberFormat="1"/></cellXfs>'
    "</styleSheet>"
)
workbook = (
    f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook {NS} {RNS}><sheets>'
    '<sheet name="August" sheetId="1" r:id="rId1"/>'
    '<sheet name="Workings" sheetId="2" state="hidden" r:id="rId2"/>'
    "</sheets></workbook>"
)
rels = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>'
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>'
    '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    "</Relationships>"
)
root_rels = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    "</Relationships>"
)
types = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="xml" ContentType="application/xml"/>'
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
    '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>'
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    "</Types>"
)

with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("[Content_Types].xml", types)
    z.writestr("_rels/.rels", root_rels)
    z.writestr("xl/workbook.xml", workbook)
    z.writestr("xl/_rels/workbook.xml.rels", rels)
    z.writestr("xl/worksheets/sheet1.xml", sheet1)
    z.writestr("xl/worksheets/sheet2.xml", sheet2)
    z.writestr("xl/sharedStrings.xml", shared)
    z.writestr("xl/styles.xml", styles)

print("wrote", OUT)
