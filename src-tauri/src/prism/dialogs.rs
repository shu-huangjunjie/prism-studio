//! Native Windows Explorer folder & document picker on a dedicated STA thread.

use windows::{
    core::{w, HRESULT, HSTRING, PCWSTR},
    Win32::{
        Foundation::{ERROR_CANCELLED, HWND},
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize,
            CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
        },
        UI::Shell::{
            Common::COMDLG_FILTERSPEC, FileOpenDialog, FileSaveDialog, IFileOpenDialog,
            IFileSaveDialog, IShellItem, SHCreateItemFromParsingName, FOS_ALLOWMULTISELECT,
            FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_OVERWRITEPROMPT,
            FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
        },
    },
};

use super::paths::normalize_windows_path;

struct ComApartment;

impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

pub fn pick_folder(owner: isize, initial_dir: String) -> Result<Option<String>, String> {
    std::thread::Builder::new()
        .name("docprism-folder-picker".into())
        .spawn(move || {
            unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
                .ok()
                .map_err(|e| format!("无法初始化文件夹选择窗口：{e}"))?;
            let _apt = ComApartment;
            show_folder_dialog(owner, &initial_dir).map_err(|e| format!("选择文件夹失败：{e}"))
        })
        .map_err(|e| format!("无法启动文件夹选择线程：{e}"))?
        .join()
        .map_err(|_| "文件夹选择窗口异常退出".to_string())?
}

pub fn pick_document(owner: isize, initial_dir: String) -> Result<Option<String>, String> {
    std::thread::Builder::new()
        .name("docprism-file-picker".into())
        .spawn(move || {
            unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
                .ok()
                .map_err(|e| format!("无法初始化文件选择窗口：{e}"))?;
            let _apt = ComApartment;
            show_file_dialog(owner, &initial_dir).map_err(|e| format!("选择文件失败：{e}"))
        })
        .map_err(|e| format!("无法启动文件选择线程：{e}"))?
        .join()
        .map_err(|_| "文件选择窗口异常退出".to_string())?
}

pub fn pick_images(owner: isize, initial_dir: String) -> Result<Vec<String>, String> {
    std::thread::Builder::new()
        .name("docprism-image-picker".into())
        .spawn(move || {
            unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
                .ok()
                .map_err(|e| format!("无法初始化图片选择窗口：{e}"))?;
            let _apt = ComApartment;
            show_images_dialog(owner, &initial_dir).map_err(|e| format!("选择图片失败：{e}"))
        })
        .map_err(|e| format!("无法启动图片选择线程：{e}"))?
        .join()
        .map_err(|_| "图片选择窗口异常退出".to_string())?
}

fn show_folder_dialog(owner: isize, initial_dir: &str) -> windows::core::Result<Option<String>> {
    unsafe {
        let dialog: IFileOpenDialog =
            CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        dialog.SetOptions(
            dialog.GetOptions()?
                | FOS_PICKFOLDERS
                | FOS_FORCEFILESYSTEM
                | FOS_PATHMUSTEXIST
                | FOS_NOCHANGEDIR,
        )?;
        dialog.SetTitle(w!("选择项目工作区文件夹（自动索引代码与文档）"))?;
        dialog.SetOkButtonLabel(w!("打开此工作区"))?;
        set_initial_folder(&dialog, initial_dir);

        if let Err(err) = dialog.Show(Some(HWND(owner as *mut _))) {
            return if err.code() == HRESULT::from_win32(ERROR_CANCELLED.0) {
                Ok(None)
            } else {
                Err(err)
            };
        }
        extract_result_path(&dialog)
    }
}


fn show_file_dialog(owner: isize, initial_dir: &str) -> windows::core::Result<Option<String>> {
    unsafe {
        let dialog: IFileOpenDialog =
            CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        dialog.SetOptions(
            dialog.GetOptions()?
                | FOS_FORCEFILESYSTEM
                | FOS_PATHMUSTEXIST
                | FOS_FILEMUSTEXIST
                | FOS_NOCHANGEDIR,
        )?;
        dialog.SetTitle(w!("打开文件（支持全部格式）"))?;

        let filters = [
            COMDLG_FILTERSPEC {
                pszName: PCWSTR(w!("所有文件 (*.*)").as_ptr()),
                pszSpec: PCWSTR(w!("*.*").as_ptr()),
            },
            COMDLG_FILTERSPEC {
                pszName: PCWSTR(w!("办公文档 (*.pptx;*.ppt;*.docx;*.doc;*.xlsx;*.xls;*.rtf;*.wps;*.et;*.dps;*.odt;*.odp;*.ods)").as_ptr()),
                pszSpec: PCWSTR(w!("*.pptx;*.ppt;*.pptm;*.ppsx;*.docx;*.doc;*.docm;*.xlsx;*.xls;*.xlsm;*.xlsb;*.rtf;*.wps;*.et;*.dps;*.odt;*.odp;*.ods").as_ptr()),
            },
            COMDLG_FILTERSPEC {
                pszName: PCWSTR(w!("文档与代码 (*.ipynb;*.md;*.pdf;*.pptx;*.docx;*.xlsx;*.py;*.js;*.ts;*.ps1;*.rs;*.html;*.csv;*.json)").as_ptr()),
                pszSpec: PCWSTR(w!("*.ipynb;*.md;*.markdown;*.mdx;*.pdf;*.pptx;*.ppt;*.docx;*.doc;*.xlsx;*.xls;*.rtf;*.wps;*.et;*.dps;*.py;*.js;*.mjs;*.ts;*.ps1;*.bat;*.cmd;*.rs;*.json;*.toml;*.yaml;*.yml;*.html;*.htm;*.csv;*.log;*.txt").as_ptr()),
            },
            COMDLG_FILTERSPEC {
                pszName: PCWSTR(w!("Jupyter Notebook (*.ipynb)").as_ptr()),
                pszSpec: PCWSTR(w!("*.ipynb").as_ptr()),
            },
            COMDLG_FILTERSPEC {
                pszName: PCWSTR(w!("图片、视频与 3D 模型 (*.png;*.jpg;*.mp4;*.webm;*.mov;*.stl;*.obj;*.step)").as_ptr()),
                pszSpec: PCWSTR(w!("*.png;*.jpg;*.jpeg;*.gif;*.webp;*.svg;*.bmp;*.mp4;*.webm;*.mov;*.m4v;*.mkv;*.avi;*.mp3;*.wav;*.stl;*.obj;*.x_t;*.x_b;*.step;*.stp;*.igs;*.iges;*.ply;*.vtk").as_ptr()),
            },
            COMDLG_FILTERSPEC {
                pszName: PCWSTR(w!("Markdown 文档 (*.md;*.markdown)").as_ptr()),
                pszSpec: PCWSTR(w!("*.md;*.markdown;*.mdx").as_ptr()),
            },
            COMDLG_FILTERSPEC {
                pszName: PCWSTR(w!("PDF 文档 (*.pdf)").as_ptr()),
                pszSpec: PCWSTR(w!("*.pdf").as_ptr()),
            },
        ];
        let _ = dialog.SetFileTypes(&filters);
        let _ = dialog.SetFileTypeIndex(1);
        set_initial_folder(&dialog, initial_dir);

        if let Err(err) = dialog.Show(Some(HWND(owner as *mut _))) {
            return if err.code() == HRESULT::from_win32(ERROR_CANCELLED.0) {
                Ok(None)
            } else {
                Err(err)
            };
        }
        extract_result_path(&dialog)
    }
}

fn show_images_dialog(owner: isize, initial_dir: &str) -> windows::core::Result<Vec<String>> {
    unsafe {
        let dialog: IFileOpenDialog =
            CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        dialog.SetOptions(
            dialog.GetOptions()?
                | FOS_ALLOWMULTISELECT
                | FOS_FORCEFILESYSTEM
                | FOS_PATHMUSTEXIST
                | FOS_FILEMUSTEXIST
                | FOS_NOCHANGEDIR,
        )?;
        dialog.SetTitle(w!("选择要插入的图片（支持多选）"))?;
        dialog.SetOkButtonLabel(w!("插入图片"))?;

        let filters = [
            COMDLG_FILTERSPEC {
                pszName: PCWSTR(w!("图片文件 (*.png;*.jpg;*.jpeg;*.webp;*.gif;*.svg;*.bmp;*.avif)").as_ptr()),
                pszSpec: PCWSTR(w!("*.png;*.jpg;*.jpeg;*.jfif;*.webp;*.gif;*.svg;*.bmp;*.avif;*.ico").as_ptr()),
            },
            COMDLG_FILTERSPEC {
                pszName: PCWSTR(w!("所有文件 (*.*)").as_ptr()),
                pszSpec: PCWSTR(w!("*.*").as_ptr()),
            },
        ];
        let _ = dialog.SetFileTypes(&filters);
        let _ = dialog.SetFileTypeIndex(1);
        set_initial_folder(&dialog, initial_dir);

        if let Err(err) = dialog.Show(Some(HWND(owner as *mut _))) {
            return if err.code() == HRESULT::from_win32(ERROR_CANCELLED.0) {
                Ok(Vec::new())
            } else {
                Err(err)
            };
        }

        let items = dialog.GetResults()?;
        let count = items.GetCount()?;
        let mut results = Vec::with_capacity(count as usize);
        for idx in 0..count {
            let item = items.GetItemAt(idx)?;
            let raw_path = item.GetDisplayName(SIGDN_FILESYSPATH)?;
            let path_str = raw_path.to_string();
            CoTaskMemFree(Some(raw_path.0.cast()));
            if let Ok(p) = path_str {
                results.push(normalize_windows_path(&p));
            }
        }
        Ok(results)
    }
}

unsafe fn set_initial_folder(dialog: &IFileOpenDialog, initial_dir: &str) {
    if !initial_dir.is_empty() {
        if let Ok(folder) =
            SHCreateItemFromParsingName::<_, _, IShellItem>(&HSTRING::from(initial_dir), None)
        {
            let _ = dialog.SetFolder(&folder);
        }
    }
}

unsafe fn extract_result_path(dialog: &IFileOpenDialog) -> windows::core::Result<Option<String>> {
    let item = dialog.GetResult()?;
    let raw_path = item.GetDisplayName(SIGDN_FILESYSPATH)?;
    let path_str = raw_path.to_string();
    CoTaskMemFree(Some(raw_path.0.cast()));
    Ok(Some(normalize_windows_path(&path_str?)))
}

pub fn pick_save_file(
    owner: isize,
    initial_dir: String,
    default_name: String,
) -> Result<Option<String>, String> {
    std::thread::Builder::new()
        .name("docprism-save-picker".into())
        .spawn(move || {
            unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
                .ok()
                .map_err(|e| format!("无法初始化保存窗口：{e}"))?;
            let _apt = ComApartment;
            show_save_dialog(owner, &initial_dir, &default_name)
                .map_err(|e| format!("选择保存路径失败：{e}"))
        })
        .map_err(|e| format!("无法启动保存对话框线程：{e}"))?
        .join()
        .map_err(|_| "保存对话框异常退出".to_string())?
}

fn show_save_dialog(
    owner: isize,
    initial_dir: &str,
    default_name: &str,
) -> windows::core::Result<Option<String>> {
    unsafe {
        let dialog: IFileSaveDialog =
            CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER)?;
        dialog.SetOptions(
            dialog.GetOptions()? | FOS_FORCEFILESYSTEM | FOS_OVERWRITEPROMPT | FOS_NOCHANGEDIR,
        )?;
        dialog.SetTitle(w!("保存文件"))?;
        if !default_name.is_empty() {
            let _ = dialog.SetFileName(&HSTRING::from(default_name));
        }
        if !initial_dir.is_empty() {
            if let Ok(folder) =
                SHCreateItemFromParsingName::<_, _, IShellItem>(&HSTRING::from(initial_dir), None)
            {
                let _ = dialog.SetFolder(&folder);
            }
        }
        if let Err(err) = dialog.Show(Some(HWND(owner as *mut _))) {
            return if err.code() == HRESULT::from_win32(ERROR_CANCELLED.0) {
                Ok(None)
            } else {
                Err(err)
            };
        }
        let item = dialog.GetResult()?;
        let raw_path = item.GetDisplayName(SIGDN_FILESYSPATH)?;
        let path_str = raw_path.to_string();
        CoTaskMemFree(Some(raw_path.0.cast()));
        Ok(Some(normalize_windows_path(&path_str?)))
    }
}

pub fn pick_save_pdf(
    owner: isize,
    initial_dir: String,
    default_name: String,
) -> Result<Option<String>, String> {
    std::thread::Builder::new()
        .name("docprism-save-pdf-picker".into())
        .spawn(move || {
            unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
                .ok()
                .map_err(|e| format!("无法初始化 PDF 保存窗口：{e}"))?;
            let _apt = ComApartment;
            show_save_pdf_dialog(owner, &initial_dir, &default_name)
                .map_err(|e| format!("选择 PDF 保存路径失败：{e}"))
        })
        .map_err(|e| format!("无法启动 PDF 保存对话框线程：{e}"))?
        .join()
        .map_err(|_| "PDF 保存对话框异常退出".to_string())?
}

fn show_save_pdf_dialog(
    owner: isize,
    initial_dir: &str,
    default_name: &str,
) -> windows::core::Result<Option<String>> {
    unsafe {
        let dialog: IFileSaveDialog =
            CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER)?;
        dialog.SetOptions(
            dialog.GetOptions()? | FOS_FORCEFILESYSTEM | FOS_OVERWRITEPROMPT | FOS_NOCHANGEDIR,
        )?;
        dialog.SetTitle(w!("导出为 PDF 文件"))?;
        dialog.SetOkButtonLabel(w!("导出 PDF"))?;

        let filters = [
            COMDLG_FILTERSPEC {
                pszName: PCWSTR(w!("PDF 文档 (*.pdf)").as_ptr()),
                pszSpec: PCWSTR(w!("*.pdf").as_ptr()),
            },
            COMDLG_FILTERSPEC {
                pszName: PCWSTR(w!("所有文件 (*.*)").as_ptr()),
                pszSpec: PCWSTR(w!("*.*").as_ptr()),
            },
        ];
        let _ = dialog.SetFileTypes(&filters);
        let _ = dialog.SetFileTypeIndex(1);
        let _ = dialog.SetDefaultExtension(w!("pdf"));

        let normalized_name = if default_name.trim().is_empty() {
            "document.pdf".to_string()
        } else if default_name.to_ascii_lowercase().ends_with(".pdf") {
            default_name.trim().to_string()
        } else {
            format!("{}.pdf", default_name.trim())
        };
        let _ = dialog.SetFileName(&HSTRING::from(&normalized_name));

        if !initial_dir.is_empty() {
            if let Ok(folder) =
                SHCreateItemFromParsingName::<_, _, IShellItem>(&HSTRING::from(initial_dir), None)
            {
                let _ = dialog.SetFolder(&folder);
            }
        }
        if let Err(err) = dialog.Show(Some(HWND(owner as *mut _))) {
            return if err.code() == HRESULT::from_win32(ERROR_CANCELLED.0) {
                Ok(None)
            } else {
                Err(err)
            };
        }
        let item = dialog.GetResult()?;
        let raw_path = item.GetDisplayName(SIGDN_FILESYSPATH)?;
        let path_str = raw_path.to_string();
        CoTaskMemFree(Some(raw_path.0.cast()));
        let mut final_path = normalize_windows_path(&path_str?);
        if !final_path.to_ascii_lowercase().ends_with(".pdf") {
            final_path.push_str(".pdf");
        }
        Ok(Some(final_path))
    }
}
