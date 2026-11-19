function plan=pivlab_workflow_stage_plan(cfg)
% Stable internal checkpoint IDs keep existing projects recoverable.
combined=isfield(cfg,'roiMaskSession') && ~isempty(cfg.roiMaskSession);
if combined
    ids=[1 3 4 5 6 7];
    titles={'图像预处理','ROI + Mask','FFT 参数','PIV 分析','速度校验','图像校验'};
else
    ids=1:7;
    titles={'图像预处理','ROI 区域','Mask 遮挡','FFT 参数','PIV 分析','速度校验','图像校验'};
end
ids=[ids 8]; titles=[titles {'Tecplot DAT 导出'}];
plan=struct('ids',ids,'titles',{titles},'count',numel(ids),'combined',combined);
end
