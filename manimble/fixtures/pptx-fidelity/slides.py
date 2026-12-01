from manim import *
from manim_slides import Slide


class Fidelity(Slide):
    def construct(self):
        paragraph = Paragraph("Left aligned longer line", "Short", alignment="left",
                              line_spacing=1.7, font="DejaVu Sans", font_size=30).to_corner(UL)
        rich = Text("Red BOLD italic", font="DejaVu Sans", font_size=34,
                    t2c={"Red": RED}, t2w={"BOLD": BOLD}, t2s={"italic": ITALIC}).shift(UP * 0.6)
        rotated = Text("Rotated 30 degrees", font="DejaVu Sans", font_size=28).rotate(PI / 6).shift(DOWN)
        scaled = Text("Scaled twice", font="DejaVu Sans", font_size=20).scale(2).to_corner(UR)
        square = Square(side_length=0.6, color=BLUE, fill_opacity=0.5).to_corner(DL)
        self.add(paragraph, rich, rotated, scaled, square)
        self.next_slide()
        # a second build with its own size: the exporter must not use the last build's for both
        more = Text("Second build", font="DejaVu Sans", font_size=44).move_to(UP * 1.6)
        self.add(more)
        self.next_slide()
