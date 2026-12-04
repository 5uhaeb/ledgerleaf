from pathlib import Path

lines = [
    "LedgerLeaf synthetic checking statement",
    "Opening balance: 1000.00",
    "2026-02-03 Fern Coffee -12.50",
    "2026-02-04 Studio deposit +850.00",
    "2026-02-05 City Market -48.32",
    "Closing balance: 1789.18",
]
stream = "BT /F1 12 Tf 55 740 Td 24 TL " + " T* ".join(f"({line}) Tj" for line in lines) + " ET\n"
objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    f"<< /Length {len(stream)} >>\nstream\n{stream}endstream",
]
pdf = bytearray(b"%PDF-1.4\n")
offsets = []
for index, entry in enumerate(objects, start=1):
    offsets.append(len(pdf))
    pdf.extend(f"{index} 0 obj\n{entry}\nendobj\n".encode())
xref = len(pdf)
pdf.extend(f"xref\n0 {len(objects)+1}\n0000000000 65535 f \n".encode())
for offset in offsets:
    pdf.extend(f"{offset:010d} 00000 n \n".encode())
pdf.extend(f"trailer\n<< /Size {len(objects)+1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
(Path(__file__).resolve().parents[1] / "tests" / "fixtures" / "statement.pdf").write_bytes(pdf)
