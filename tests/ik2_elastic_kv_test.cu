#include <cuda_runtime.h>
#define IK2_ELASTIC_KV_TESTING
#include "../src/ik2/ik2_elastic_kv.hpp"
#include <iostream>
#include <vector>
#include <stdexcept>
static void check(cudaError_t e) { if (e != cudaSuccess) throw std::runtime_error(cudaGetErrorString(e)); }
static void require(bool pass, const char* message) { if (!pass) throw std::runtime_error(message); }
int main() {
    try {
        check(cudaSetDevice(0));
        check(cudaFree(nullptr));
        ik2::ElasticKV kv;
        kv.init(0);
        constexpr size_t MiB = 1024 * 1024;
        void* k = kv.allocate(32 * MiB);
        void* v = kv.allocate(32 * MiB);
        require(kv.committed_bytes() == 0, "reservation physically allocated memory");
        const size_t reserved = kv.reserved_bytes();
        kv.ensure_rows(4 * MiB, 1);
        const size_t small = kv.committed_bytes();
        check(cudaMemset(k, 0x35, MiB));
        check(cudaMemset(v, 0x79, MiB));
        auto verify = [&]() {
            std::vector<unsigned char> out(MiB);
            check(cudaMemcpy(out.data(), k, MiB, cudaMemcpyDeviceToHost));
            for (auto c : out) require(c == 0x35, "K prefix corrupted");
            check(cudaMemcpy(out.data(), v, MiB, cudaMemcpyDeviceToHost));
            for (auto c : out) require(c == 0x79, "V prefix corrupted");
        };
        kv.ensure_rows(24 * MiB, 1);
        require(kv.committed_bytes() > small, "growth did not allocate");
        verify();
        kv.trim_rows(4 * MiB, 1);
        require(kv.committed_bytes() == small, "trim did not release physical chunks");
        verify();
        kv.test_fail_after_chunks(2); // partially grow K, then fail before V grows
        bool allocation_failed = false;
        try { kv.ensure_rows(24 * MiB, 1); } catch (const std::runtime_error&) { allocation_failed = true; }
        require(allocation_failed && kv.committed_bytes() == small && kv.healthy(), "partial growth rollback failed");
        verify();
        kv.test_fail_after_chunks(std::numeric_limits<size_t>::max());
        kv.ensure_rows(24 * MiB, 1);
        verify();
        check(cudaMemset((char*)k + 23 * MiB, 0x22, MiB));
        check(cudaDeviceSynchronize());
        const size_t before = kv.committed_bytes();
        bool rejected = false;
        try { kv.ensure_rows(33 * MiB, 1); } catch (const std::out_of_range&) { rejected = true; }
        require(rejected && kv.committed_bytes() == before, "oversize changed existing backing");
        verify();
        require(kv.reserved_bytes() == reserved, "virtual reservation changed");
        std::cout << "PASS: VMM reserve, grow, trim, regrow, K/V prefix preservation, partial-OOM rollback, capacity rejection; peak "
                  << before / MiB << " MiB physical backing\n";
        return 0;
    } catch (const std::exception& e) { std::cerr << "FAIL: " << e.what() << '\n'; return 1; }
}
