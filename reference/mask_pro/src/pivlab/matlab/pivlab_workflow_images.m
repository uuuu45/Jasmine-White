function paths=pivlab_workflow_images(cfg,previewOnly)
% Select all, the first N, or explicitly chosen files in one image folder.
if nargin<2, previewOnly=false; end
assert(isfolder(cfg.imageDir),'workflow:Images','Image directory does not exist: %s',cfg.imageDir);
extensions={'.tif','.tiff','.png','.jpg','.jpeg','.bmp'};
selected={};
if isfield(cfg,'selectedImages'), selected=cellstr(string(cfg.selectedImages(:))); end
if ~isempty(selected)
    paths=selected(:);
    if previewOnly, paths=paths(1); end
    [ok,root]=fileattrib(cfg.imageDir);
    assert(ok,'workflow:Images','Cannot resolve image directory.');
    for k=1:numel(paths)
        if ~isfile(paths{k}), paths{k}=fullfile(cfg.imageDir,paths{k}); end
        [exists,info]=fileattrib(paths{k});
        assert(exists && ~info.directory,'workflow:SelectedImage','Selected image does not exist: %s',paths{k});
        paths{k}=info.Name;
        assert(strcmpi(fileparts(paths{k}),root.Name),'workflow:SelectedImage',...
            'Each condition must select images from its own image directory.');
        [~,~,ext]=fileparts(paths{k});
        assert(any(strcmpi(ext,extensions)),'workflow:SelectedImage','Unsupported selected image: %s',paths{k});
    end
    assert(numel(unique(lower(string(paths))))==numel(paths),'workflow:SelectedImage','Duplicate selected images.');
    [~,order]=sort(lower(string(paths))); paths=paths(order);
else
    listing=dir(cfg.imageDir); paths=cell(0,1);
    for k=1:numel(listing)
        [~,~,ext]=fileparts(listing(k).name);
        if ~listing(k).isdir && any(strcmpi(ext,extensions))
            paths{end+1,1}=fullfile(listing(k).folder,listing(k).name); %#ok<AGROW>
        end
    end
    [~,order]=sort(lower(string(paths))); paths=paths(order);
    if previewOnly
        paths=paths(1:min(1,numel(paths)));
    elseif ~isinf(cfg.maxImages)
        validateattributes(cfg.maxImages,{'numeric'},{'scalar','integer','finite','>=',2});
        assert(numel(paths)>=cfg.maxImages,'workflow:Count',...
            'Requested %d images, but only %d are available.',cfg.maxImages,numel(paths));
        paths=paths(1:cfg.maxImages);
    else
        assert(isscalar(cfg.maxImages) && cfg.maxImages>0,'workflow:Count','Invalid image count.');
    end
end
if previewOnly
    assert(~isempty(paths),'workflow:Count','A preview needs one selected image.');
else
    assert(numel(paths)>=2,'workflow:Count','A condition needs at least two selected images.');
end
end
