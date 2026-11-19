function roi=pivlab_workflow_roi(action,filename,value)
% Read native PIVlab session roirect, or save reusable coordinates only.
switch action
    case 'read'
        [~,~,ext]=fileparts(filename);
        if strcmpi(ext,'.json')
            data=jsondecode(fileread(filename));
        else
            variables=whos('-file',filename); names={variables.name};
            wanted=intersect(names,{'roirect','roi_enabled','image_size'});
            assert(ismember('roirect',wanted),'workflow:ROIFile','MAT/session file has no roirect variable.');
            data=load(filename,wanted{:});
        end
        assert(isfield(data,'roirect'),'workflow:ROIFile','ROI file has no roirect field.');
        validateattributes(data.roirect,{'numeric'},{'real','finite'});
        if ~isempty(data.roirect)
            validateattributes(data.roirect,{'numeric'},{'vector','numel',4});
        end
        rectangle=double(data.roirect(:)');
        if isempty(rectangle)
            roi=struct('enabled',false,'start',[1 1],'end',[],'roirect',[]);
        else
            validateattributes(rectangle,{'numeric'},{'size',[1 4],'integer','finite','positive'});
            roi=struct('enabled',true,'start',rectangle(1:2),...
                'end',rectangle(1:2)+rectangle(3:4),'roirect',rectangle);
        end
        roi.imageSize=[];
        if isfield(data,'image_size') && ~isempty(data.image_size)
            validateattributes(data.image_size,{'numeric'},{'vector','numel',2,'integer','finite','positive'});
            roi.imageSize=double(data.image_size(:)');
        end
    case 'write'
        roi=value;
        roirect=roi.roirect; roi_enabled=roi.enabled; %#ok<NASGU>
        image_size=roi.imageSize; %#ok<NASGU>
        coordinate_system='Original image pixels: (1,1) top left, x right, y down'; %#ok<NASGU>
        [~,~,ext]=fileparts(filename);
        if strcmpi(ext,'.json')
            data=struct('roirect',roirect,'roi_enabled',roi_enabled,'image_size',image_size,...
                'coordinate_system',coordinate_system);
            fid=fopen(filename,'w','n','UTF-8');
            assert(fid~=-1,'workflow:ROIFile','Cannot write ROI coordinates.');
            closer=onCleanup(@()fclose(fid)); %#ok<NASGU>
            fprintf(fid,'%s',jsonencode(data,'PrettyPrint',true));
        else
            save(filename,'roirect','roi_enabled','image_size','coordinate_system');
        end
    otherwise
        error('workflow:ROIAction','Choose read or write.');
end
end
