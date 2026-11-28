#pragma once

// Windows-only, opt-in physical backing for stable-address, token-major KV.
// The caller owns synchronization with ALL users and the retained-row boundary.
#if defined(_WIN32) && !defined(MAYA_USE_HIP)
#include <cuda.h>
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <limits>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

namespace ik2 {
class ElasticKV {
    HMODULE library_ = nullptr;
    CUdevice device_ = 0;
    size_t chunk_ = 0;
    bool healthy_ = true;
#ifdef IK2_ELASTIC_KV_TESTING
    size_t fail_after_ = std::numeric_limits<size_t>::max();
#endif
    CUmemAllocationProp prop_{};
    CUmemAccessDesc access_{};
    struct Buffer {
        CUdeviceptr address = 0;
        size_t capacity = 0, reserved = 0;
        std::vector<CUmemGenericAllocationHandle> handles;
    };
    std::vector<std::unique_ptr<Buffer>> buffers_;
#define IK2_VMM_FUNCTION(name) decltype(&::name) name##_ = nullptr
    IK2_VMM_FUNCTION(cuDeviceGet);
    IK2_VMM_FUNCTION(cuDeviceGetAttribute);
    IK2_VMM_FUNCTION(cuMemGetAllocationGranularity);
    IK2_VMM_FUNCTION(cuMemAddressReserve);
    IK2_VMM_FUNCTION(cuMemAddressFree);
    IK2_VMM_FUNCTION(cuMemCreate);
    IK2_VMM_FUNCTION(cuMemMap);
    IK2_VMM_FUNCTION(cuMemSetAccess);
    IK2_VMM_FUNCTION(cuMemUnmap);
    IK2_VMM_FUNCTION(cuMemRelease);
    IK2_VMM_FUNCTION(cuCtxSynchronize);
#undef IK2_VMM_FUNCTION
    static void check(CUresult result, const char* op) {
        if (result != CUDA_SUCCESS)
            throw std::runtime_error(std::string("elastic KV ") + op + " failed (CUDA driver " +
                                     std::to_string((int) result) + ")");
    }
    size_t rounded(size_t bytes) const {
        if (bytes > std::numeric_limits<size_t>::max() - (chunk_ - 1))
            throw std::overflow_error("elastic KV capacity overflow");
        return (bytes + chunk_ - 1) / chunk_ * chunk_;
    }
    static size_t row_bytes(size_t rows, size_t stride) {
        if (!stride || rows > std::numeric_limits<size_t>::max() / stride)
            throw std::overflow_error("elastic KV row size overflow");
        return rows * stride;
    }
    // Each handle owns exactly one independent chunk. Prefix chunks are never moved.
    void remove_last(Buffer& b) {
        const size_t index = b.handles.size() - 1;
        const auto unmap = cuMemUnmap_(b.address + index * chunk_, chunk_);
        if (unmap != CUDA_SUCCESS) healthy_ = false;
        check(unmap, "unmap");
        const auto handle = b.handles.back();
        b.handles.pop_back();
        const auto release = cuMemRelease_(handle);
        if (release != CUDA_SUCCESS) healthy_ = false;
        check(release, "release physical chunk");
    }
public:
    ElasticKV() = default;
    ElasticKV(const ElasticKV&) = delete;
    ElasticKV& operator=(const ElasticKV&) = delete;
    ~ElasticKV() {
        if (!library_) return;
        if (cuCtxSynchronize_) cuCtxSynchronize_();
        for (auto& b : buffers_) {
            while (!b->handles.empty()) {
                const size_t index = b->handles.size() - 1;
                const auto handle = b->handles.back();
                b->handles.pop_back();
                if (cuMemUnmap_) cuMemUnmap_(b->address + index * chunk_, chunk_);
                if (cuMemRelease_) cuMemRelease_(handle);
            }
            if (cuMemAddressFree_) cuMemAddressFree_(b->address, b->reserved);
        }
        FreeLibrary(library_);
    }
    void init(int ordinal) {
        if (library_) throw std::logic_error("elastic KV already initialized");
        library_ = LoadLibraryW(L"nvcuda.dll");
        if (!library_) throw std::runtime_error("elastic KV cannot open nvcuda.dll");
#define IK2_LOAD_VMM(name) \
        name##_ = reinterpret_cast<decltype(name##_)>(GetProcAddress(library_, #name)); \
        if (!name##_) throw std::runtime_error("elastic KV driver does not export " #name)
        IK2_LOAD_VMM(cuDeviceGet);
        IK2_LOAD_VMM(cuDeviceGetAttribute);
        IK2_LOAD_VMM(cuMemGetAllocationGranularity);
        IK2_LOAD_VMM(cuMemAddressReserve);
        IK2_LOAD_VMM(cuMemAddressFree);
        IK2_LOAD_VMM(cuMemCreate);
        IK2_LOAD_VMM(cuMemMap);
        IK2_LOAD_VMM(cuMemSetAccess);
        IK2_LOAD_VMM(cuMemUnmap);
        IK2_LOAD_VMM(cuMemRelease);
        IK2_LOAD_VMM(cuCtxSynchronize);
#undef IK2_LOAD_VMM
        check(cuDeviceGet_(&device_, ordinal), "get device");
        int supported = 0;
        check(cuDeviceGetAttribute_(&supported, CU_DEVICE_ATTRIBUTE_VIRTUAL_MEMORY_MANAGEMENT_SUPPORTED, device_),
              "query VMM support");
        if (!supported) throw std::runtime_error("elastic KV unavailable on this device/driver");
        prop_.type = CU_MEM_ALLOCATION_TYPE_PINNED;
        prop_.location.type = CU_MEM_LOCATION_TYPE_DEVICE;
        prop_.location.id = device_;
        size_t granularity = 0;
        check(cuMemGetAllocationGranularity_(&granularity, &prop_, CU_MEM_ALLOC_GRANULARITY_MINIMUM), "granularity");
        chunk_ = (8 * 1024 * 1024 + granularity - 1) / granularity * granularity;
        access_.location = prop_.location;
        access_.flags = CU_MEM_ACCESS_FLAGS_PROT_READWRITE;
    }
    void* allocate(size_t capacity) {
        if (!chunk_ || !capacity) throw std::logic_error("elastic KV invalid allocation");
        auto b = std::make_unique<Buffer>();
        b->capacity = capacity;
        b->reserved = rounded(capacity);
        buffers_.reserve(buffers_.size() + 1);
        // No preferred address: let the driver find a free range once, then retain it.
        check(cuMemAddressReserve_(&b->address, b->reserved, chunk_, 0, 0), "reserve address range");
        void* result = reinterpret_cast<void*>((uintptr_t) b->address);
        buffers_.push_back(std::move(b));
        return result;
    }
    void ensure_rows(size_t rows, size_t stride) {
        if (!healthy_) throw std::runtime_error("elastic KV driver cleanup failed; restart the engine");
        const size_t bytes = row_bytes(rows, stride);
        const size_t want = rounded(bytes) / chunk_;
        std::vector<size_t> old;
        old.reserve(buffers_.size());
        bool change = false;
        for (auto& b : buffers_) {
            if (bytes > b->capacity) throw std::out_of_range("elastic KV request exceeds context capacity");
            old.push_back(b->handles.size());
            b->handles.reserve(std::max(want, b->handles.size()));
            change |= b->handles.size() < want;
        }
        if (!change) return;
        check(cuCtxSynchronize_(), "synchronize before growth");
        try {
            for (auto& b : buffers_) while (b->handles.size() < want) {
#ifdef IK2_ELASTIC_KV_TESTING
                if (fail_after_ == 0) throw std::runtime_error("injected physical allocation failure");
                if (fail_after_ != std::numeric_limits<size_t>::max()) --fail_after_;
#endif
                CUmemGenericAllocationHandle handle = 0;
                check(cuMemCreate_(&handle, chunk_, &prop_, 0), "allocate physical chunk");
                const CUdeviceptr address = b->address + b->handles.size() * chunk_;
                const CUresult mapped = cuMemMap_(address, chunk_, 0, handle, 0);
                if (mapped != CUDA_SUCCESS) {
                    const CUresult released = cuMemRelease_(handle);
                    if (released != CUDA_SUCCESS) healthy_ = false;
                    check(released, "release unmapped chunk");
                    check(mapped, "map chunk");
                }
                const CUresult access = cuMemSetAccess_(address, chunk_, &access_, 1);
                if (access != CUDA_SUCCESS) {
                    const auto unmapped = cuMemUnmap_(address, chunk_);
                    if (unmapped != CUDA_SUCCESS) healthy_ = false;
                    check(unmapped, "unmap inaccessible chunk");
                    const auto released = cuMemRelease_(handle);
                    if (released != CUDA_SUCCESS) healthy_ = false;
                    check(released, "release inaccessible chunk");
                    check(access, "set access");
                }
                b->handles.push_back(handle); // capacity reserved before any mapping
            }
        } catch (...) {
            // Restore physical commitment exactly; no pre-existing rows are unmapped.
            for (size_t i = 0; i < buffers_.size(); ++i)
                while (buffers_[i]->handles.size() > old[i]) remove_last(*buffers_[i]);
            throw;
        }
    }
    void trim_rows(size_t rows, size_t stride) {
        if (!healthy_) throw std::runtime_error("elastic KV driver cleanup failed; restart the engine");
        const size_t keep = rounded(row_bytes(rows, stride)) / chunk_;
        bool change = false;
        for (const auto& b : buffers_) change |= b->handles.size() > keep;
        if (!change) return;
        check(cuCtxSynchronize_(), "synchronize before trim");
        for (auto& b : buffers_) while (b->handles.size() > keep) remove_last(*b);
    }
    size_t committed_bytes() const {
        size_t n = 0;
        for (const auto& b : buffers_) n += b->handles.size() * chunk_;
        return n;
    }
    bool healthy() const { return healthy_; }
#ifdef IK2_ELASTIC_KV_TESTING
    void test_fail_after_chunks(size_t n) { fail_after_ = n; }
#endif
    size_t reserved_bytes() const {
        size_t n = 0;
        for (const auto& b : buffers_) n += b->reserved;
        return n;
    }
};
} // namespace ik2
#endif
