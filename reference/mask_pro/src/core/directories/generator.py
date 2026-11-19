"""Experiment condition generation; no GUI or external source dependency."""
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from src.core.layout import LAYOUT, VIDEO_OUTPUT, EXPERIMENT_CONFIG

def stage_paths(case):
    result = []
    for stage in LAYOUT.values():
        matches = [case/name for name in [stage['name'], *stage['aliases']] if (case/name).exists()]
        if len(matches)>1:
            raise ValueError(f'同一阶段存在多个目录，请先确认数据归属：{matches}')
        result.append(matches[0] if matches else case/stage['name'])
    return result


@dataclass(frozen=True)
class Settings:
    date: str
    angle: int
    start: int
    maximum: int
    step: int
    repeats: int
    modes: tuple[str, ...]
    output: Path
    config: bool = True

    def validate(self):
        if len(self.date) != 6 or not self.date.isascii() or not self.date.isdigit():
            raise ValueError("日期请使用六位数字，例如 260101。")
        try:
            datetime.strptime(self.date, "%y%m%d")
        except ValueError:
            raise ValueError("日期无效，请检查年月日。") from None
        if not 0 <= self.angle <= 360:
            raise ValueError("角度需要在 0～360 之间。")
        if not 0 <= self.start <= self.maximum <= 999999:
            raise ValueError("功率编号需满足：0 ≤ 起始功率 ≤ 最大功率 ≤ 999999。")
        if self.step <= 0 or not 1 <= self.repeats <= 999:
            raise ValueError("步长必须大于 0；每个工况的组数需要在 1～999 之间。")
        if (self.maximum - self.start) % self.step:
            raise ValueError("按当前步长无法到达最大功率，请调整最大值或步长。")
        if not self.modes or any(m not in ("gain", "nogain") for m in self.modes):
            raise ValueError("请至少选择一种增益状态。")
        if len(self.names()) > 20000:
            raise ValueError("一次最多生成 20000 组，请缩小范围。")
        if not self.output.is_dir():
            raise ValueError("请选择一个已存在的输出文件夹。")

    def names(self):
        if self.step <= 0 or self.repeats < 1:
            return []
        count = max(0, (self.maximum - self.start) // self.step + 1)
        if count * self.repeats * len(self.modes) > 20000:
            raise ValueError("一次最多生成 20000 组，请缩小范围。")
        return [f"d{self.angle:03d}_{mode}_v{power:03d}_r{run:02d}"
                for mode in self.modes
                for power in range(self.start, self.maximum + 1, self.step)
                for run in range(1, self.repeats + 1)]

    def paths(self):
        base = self.output / self.date
        paths = [base]
        if self.config:
            paths.append(base / EXPERIMENT_CONFIG)
        paths.append(base / VIDEO_OUTPUT)
        for name in self.names():
            paths.extend([base / name, *stage_paths(base / name)])
        return paths


def generate(settings: Settings, progress=None):
    settings.validate()
    paths = settings.paths()
    # Check every target before making changes. Existing folders and files are never replaced.
    for path in paths:
        if path.is_symlink() or (path.exists() and not path.is_dir()):
            raise ValueError(f"目标路径被文件或链接占用：\n{path}")
    made = skipped = 0
    for i, path in enumerate(paths, 1):
        try:
            path.mkdir()
            made += 1
        except FileExistsError:
            if path.is_symlink() or not path.is_dir():
                raise ValueError(f"目标路径被文件或链接占用：\n{path}") from None
            skipped += 1
        if progress and (i % 30 == 0 or i == len(paths)):
            progress(i, len(paths))
    return made, skipped
