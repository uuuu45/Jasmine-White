function prepared = pivlab_workflow_prepare(cfg, inspectAllImages)
% Validate all inputs before creating output or launching PIVlab.
if nargin<2, inspectAllImages=true; end
if ~isfield(cfg,'selectedImages'), cfg.selectedImages={}; end
if ~isfield(cfg,'roiMaskSession'), cfg.roiMaskSession=''; end
geometry=[];
roiImageSize=[];
if ~isempty(cfg.roiMaskSession)
    geometry=pivlab_workflow_geometry(cfg.roiMaskSession,cfg.maskSourceFrame);
    cfg.roiEnabled=geometry.enabled; cfg.roiStart=geometry.start; cfg.roiEnd=geometry.end;
    cfg.maskPath=cfg.roiMaskSession;
    roiImageSize=geometry.imageSize;
elseif isfield(cfg,'roiPath') && ~isempty(cfg.roiPath)
    roi=pivlab_workflow_roi('read',cfg.roiPath);
    assert(roi.enabled,'workflow:ROIFile','独立 ROI MAT 必须包含有效的 roirect。');
    cfg.roiEnabled=roi.enabled; cfg.roiStart=roi.start; cfg.roiEnd=roi.end;
    roiImageSize=roi.imageSize;
end
required = fieldnames(pivlab_workflow_config());
assert(all(isfield(cfg,required)), 'workflow:Config', 'Configuration fields are missing.');
assert(isfolder(cfg.imageDir),'workflow:Images','Image directory does not exist: %s',cfg.imageDir);
cfg.outputRoot=pivlab_workflow_output(cfg.imageDir);
assert(isfile(fullfile(cfg.pivlabDir,'PIVlab_GUI.m')),'workflow:PIVlab','PIVlab_GUI.m not found.');
source = fileread(fullfile(cfg.pivlabDir,'PIVlab_GUI.m'));
assert(~isempty(regexp(source,'version\s*=\s*''3\.14''','once')),...
    'workflow:Version','This adapter has been verified for PIVlab 3.14.');
integer(cfg.claheSize,2,inf,'CLAHE size');
integer(cfg.highpassSize,1,inf,'Highpass size');
integer(cfg.wienerSize,1,inf,'Wiener size');
integer(cfg.maskSourceFrame,1,inf,'Mask source frame');
integer(cfg.firstStep,1,inf,'First-pass step');
integer(cfg.subpixel,1,2,'Subpixel estimator');
integer(cfg.correlationQuality,1,3,'Correlation quality');
validateattributes(cfg.passWindows,{'numeric'},{'vector','integer','finite','>=',8});
windows = cfg.passWindows(:)';
assert(numel(windows)>=1 && numel(windows)<=4 && all(diff(windows)<=0) && all(mod(windows,2)==0),...
    'workflow:Windows','Use 1-4 non-increasing even FFT window sizes.');
assert(cfg.firstStep<=windows(1),'workflow:Step','Step must not exceed the first FFT window.');
validateattributes(cfg.correlationThreshold,{'numeric'},{'scalar','finite','>=',0,'<=',1});
validateattributes(cfg.stdThreshold,{'numeric'},{'scalar','finite','positive'});
validateattributes(cfg.medianThreshold,{'numeric'},{'scalar','finite','>=',0.5,'<=',10});
flags={'clahe','autoContrast','highpass','wiener','intensityCapping','roiEnabled',...
    'disableAutocorrelation','velocityAuto','imageCorrelation','stdFilter','medianFilter',...
    'interpolate','showPivlab'};
for k=1:numel(flags)
    validateattributes(cfg.(flags{k}),{'logical','numeric'},{'scalar','binary'});
end
extensions={'.tif','.tiff','.png','.jpg','.jpeg','.bmp'};
paths=pivlab_workflow_images(cfg,~inspectAllImages);
imageSize=[];
for k=1:numel(paths)
    info=imfinfo(paths{k});
    assert(numel(info)==1,'workflow:TIFF','Only single-frame image files are supported: %s',paths{k});
    sz=[info.Height info.Width];
    if k==1, imageSize=sz; end
    assert(isequal(sz,imageSize),'workflow:Dimensions','Image dimensions differ: %s',paths{k});
end
% Decode the first image here; every pair is decoded again by native PIVlab.
firstImage=imread(paths{1});
assert(~isempty(firstImage),'workflow:Decode','The first image is empty.');
if ~isempty(roiImageSize)
    assert(isequal(roiImageSize,imageSize),'workflow:GeometrySize',...
        'ROI 文件的图像尺寸与当前工况不同。');
end
if cfg.roiEnabled
    validateattributes(cfg.roiStart,{'numeric'},{'size',[1 2],'integer','finite','positive'});
    endpoint=cfg.roiEnd;
    if isempty(endpoint), endpoint=[imageSize(2) imageSize(1)]; end
    validateattributes(endpoint,{'numeric'},{'size',[1 2],'integer','finite','positive'});
    assert(all(endpoint>cfg.roiStart) && all(endpoint<=[imageSize(2) imageSize(1)]),...
        'workflow:ROI','ROI end must be below/right of the start and within the image.');
    roiRect=[cfg.roiStart endpoint-cfg.roiStart];
    extent=roiRect(3:4)+1;
else
    roiRect=[];
    extent=[imageSize(2) imageSize(1)];
end
assert(all(extent>=max(windows)),'workflow:ROI','ROI is smaller than the largest FFT window.');
% Loading a native mask uses exactly one selected source frame, repeated later.
maskPositions=cell(0,5);
maskWarnings={};
maskBinary=false(imageSize);
maskDescription='No mask (empty path)';
if strlength(string(cfg.maskPath))>0
    assert(isfile(cfg.maskPath),'workflow:MaskPath','Mask file does not exist: %s',cfg.maskPath);
    [~,~,ext]=fileparts(cfg.maskPath);
    if strcmpi(ext,'.mat')
        variables=whos('-file',cfg.maskPath);
        names={variables.name};
        assert(ismember('masks_in_frame',names),'workflow:MaskFormat','MAT file must contain masks_in_frame.');
        data=load(cfg.maskPath,'masks_in_frame');
        frames=data.masks_in_frame;
        if ~isempty(geometry) && isempty(frames)
            maskPositions=cell(0,5);
        else
            assert(iscell(frames) && numel(frames)>=cfg.maskSourceFrame,'workflow:MaskFrame',...
                'The selected mask source frame does not exist.');
            maskPositions=frames{cfg.maskSourceFrame};
        end
        if ~isempty(geometry) && isempty(maskPositions), maskPositions=cell(0,5); end
        assert(iscell(maskPositions) && ( ~isempty(maskPositions) || ~isempty(geometry)) && size(maskPositions,2)==5,...
            'workflow:MaskFormat','Selected mask frame must contain native PIVlab masks (5 columns).');
        [maskPositions,maskWarnings]=pivlab_workflow_normalize_masks(maskPositions,cfg.maskPath);
        % No addpath side effects during input confirmation.
        oldpath=path; cleanup=onCleanup(@()path(oldpath)); %#ok<NASGU>
        addpath(cfg.pivlabDir,'-begin');
        maskBinary=mask.convert_masks_to_binary(imageSize,maskPositions);
        maskDescription=sprintf('Native MAT, source frame %d, %d shapes',...
            cfg.maskSourceFrame,size(maskPositions,1));
        if ~isempty(maskWarnings)
            maskDescription=sprintf('原生 Mask：%d 个有效遮罩；忽略 %d 条无面积记录',size(maskPositions,1),numel(maskWarnings));
        end
    else
        assert(any(strcmpi(ext,extensions)),'workflow:MaskFormat','Mask must be a native MAT or binary image.');
        pixels=imread(cfg.maskPath);
        assert(ismatrix(pixels) && isequal(size(pixels),imageSize),'workflow:MaskSize',...
            'Binary mask must be single-channel and match the original image size.');
        assert(numel(unique(pixels(:)))<=2,'workflow:MaskBinary','Mask image must be binary (at most two pixel values).');
        maskBinary=pixels~=0;
        % Contours on pixel edges preserve the white/black pixel convention;
        % tracing only pixel centers would discard one boundary row/column.
        contours=contourc(double(padarray(maskBinary,[1 1],0)),[.5 .5]);
        cursor=1; shape=0;
        while cursor<size(contours,2)
            count=contours(2,cursor);
            pos=contours(:,cursor+(1:count))'-1;
            cursor=cursor+count+1; shape=shape+1;
            maskPositions(end+1,:)={'ROI_object_external',pos,...
                [1 0.4 0.1],'Imported mask',sprintf('workflow_mask_%d',shape)}; %#ok<AGROW>
        end
        oldpath=path; cleanup=onCleanup(@()path(oldpath)); %#ok<NASGU>
        addpath(cfg.pivlabDir,'-begin');
        reconstructed=mask.convert_masks_to_binary(imageSize,maskPositions);
        assert(isequal(reconstructed,maskBinary),'workflow:MaskConversion',...
            'Mask cannot be represented exactly as native PIVlab polygons; use a native MAT mask.');
        maskDescription=sprintf('Binary image, %d shapes',size(maskPositions,1));
    end
    assert(any(maskBinary(:)) || (~isempty(geometry) && isempty(maskPositions)),...
        'workflow:EmptyMask','Selected mask contains no excluded image pixels.');
    assert(~all(maskBinary(:)),'workflow:FullMask','Mask excludes the entire image.');
end
cfg.passWindows=windows;
prepared=struct('config',cfg,'imagePaths',{paths},'imageSize',imageSize,...
    'pairCount',numel(paths)-1,'roiRect',roiRect,'maskPositions',{maskPositions},...
    'maskBinary',maskBinary,'maskDescription',maskDescription,'firstImage',firstImage,...
    'maskWarnings',{maskWarnings},...
    'allImagesInspected',logical(inspectAllImages));
end

function integer(value,lo,hi,label)
validateattributes(value,{'numeric'},{'scalar','finite','integer','>=',lo,'<=',hi},'',label);
end
