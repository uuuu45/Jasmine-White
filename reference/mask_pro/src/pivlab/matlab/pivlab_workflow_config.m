function cfg = pivlab_workflow_config()
% Default inputs for the 100-image, seven-checkpoint PIVlab workflow.
here = fileparts(mfilename('fullpath'));
workspace = getenv('CAVITY_EXPERIMENT_ROOT');
if isempty(workspace), workspace=fullfile(pwd,'experiments'); end
experiment = fullfile(workspace,'example_case');
cfg = struct;
cfg.pivlabDir = fullfile(getenv('APPDATA'),'MathWorks','MATLAB Add-Ons','Toolboxes','PIVlab');
cfg.imageDir = fullfile(experiment,'00_raw');
cfg.outputRoot = pivlab_workflow_output(cfg.imageDir); % Derived, never an independent input.
cfg.maxImages = Inf; % Inf = all images; a finite number = first N.
cfg.selectedImages = {}; % Nonempty = explicitly selected files for this condition.
cfg.clahe = true;
cfg.claheSize = 64;
cfg.autoContrast = true;
cfg.highpass = false;
cfg.highpassSize = 15;
cfg.wiener = false;
cfg.wienerSize = 3;
cfg.intensityCapping = false;
cfg.roiEnabled = true;
cfg.roiStart = [1 1];
cfg.roiEnd = []; % Empty = bottom-right image coordinate.
cfg.maskPath = ''; % Empty = no mask. White/nonzero pixels are excluded.
cfg.roiMaskSession = ''; % Optional native session supplies BOTH ROI and masks.
cfg.maskSourceFrame = 1;
cfg.passWindows = [64 32 16];
cfg.firstStep = 32;
cfg.subpixel = 1; % 1: Gauss 2x3-point, 2: 2D Gauss.
cfg.correlationQuality = 1; % Standard / High / Extreme.
cfg.disableAutocorrelation = false;
cfg.velocityAuto = true;
cfg.imageCorrelation = true;
cfg.correlationThreshold = 0.5;
cfg.stdFilter = false;
cfg.stdThreshold = 7;
cfg.medianFilter = false;
cfg.medianThreshold = 3;
cfg.interpolate = true;
cfg.showPivlab = true;
end
